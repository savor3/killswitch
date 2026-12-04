// A small x402 seller for testing: it sells a "market report" for 0.01 USDC per request and collects the payment
// on-chain itself (it is its own facilitator). Local:  npx tsx scripts/x402-seller.ts
// Test pages: /report (the price below), /premium (50 USDC, to test caps), /moved (same site, but paid at
// another wallet, as if the site were hacked: the guardian should notice).
//   KS_DEPLOYMENT  deployment file (default deployments/current.json)
//   KS_SELLER_KEY  the seller's key, which receives the USDC and pays gas to collect it (Anvil's on the local chain)
//   KS_X402_PORT   port (default 4021), KS_X402_PRICE price in USDC (default 0.01)
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MockERC20Abi } from "../shared/abi.js";
import { ANVIL_KEYS, X402_NETWORKS, b64encode, parseX402Header, type Deployment, type X402Requirement } from "../shared/protocol.js";

const dep: Deployment = JSON.parse(readFileSync(process.env.KS_DEPLOYMENT ?? "deployments/current.json", "utf8"));
const rpc = process.env.KS_RPC ?? dep.rpc;
const key = (process.env.KS_SELLER_KEY as Hex | undefined) ?? (dep.chainId === 31337 ? ANVIL_KEYS.vendor : undefined);
if (!key) throw new Error("KS_SELLER_KEY is required off the local chain");
const seller = privateKeyToAccount(key);
const chain = { id: dep.chainId, name: `chain-${dep.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
const pub = createPublicClient({ chain, transport: http(rpc) });
const wallet = createWalletClient({ account: seller, chain, transport: http(rpc) });

const usdc = dep.tokens.USDC;
const network = X402_NETWORKS[dep.chainId] ?? `eip155:${dep.chainId}`;
const port = Number(process.env.KS_X402_PORT ?? 4021);
const tokenName = await pub.readContract({ address: usdc.address, abi: MockERC20Abi, functionName: "name" });
const PRICE = process.env.KS_X402_PRICE ?? "0.01";
const payTo = seller.address;
const MOVED_TO = privateKeyToAccount(ANVIL_KEYS.attacker).address;

const app = new Hono();

function requirement(resource: string, price: bigint, payTo: `0x${string}`): X402Requirement {
  return {
    scheme: "exact",
    network,
    maxAmountRequired: price.toString(),
    resource,
    description: "BTC market report (test data)",
    mimeType: "application/json",
    payTo,
    maxTimeoutSeconds: 600,
    asset: usdc.address,
    extra: { name: tokenName, version: "2" },
  };
}

// v2: the same offer in v2 terms (CAIP-2 network, amount), behind a Permit2 offer the buyer must pass over
const networkV2 = `eip155:${dep.chainId}`;
function requiredV2(resource: string, price: bigint, payTo: `0x${string}`) {
  const offer = { scheme: "exact", network: networkV2, asset: usdc.address, amount: price.toString(), payTo, maxTimeoutSeconds: 600 };
  return {
    x402Version: 2,
    error: "PAYMENT-SIGNATURE header is required",
    resource: { url: resource, description: "BTC market report (test data)", mimeType: "application/json" },
    accepts: [
      { ...offer, extra: { name: tokenName, version: "2", assetTransferMethod: "permit2" } },
      { ...offer, extra: { name: tokenName, version: "2" } },
    ],
  };
}

const page = (priceText: string, to: `0x${string}`, version: 1 | 2 = 1) => async (c: any) => {
  const price = parseUnits(priceText, usdc.decimals);
  const payTo = to;
  const req = requirement(c.req.url, price, payTo);
  const ask402 = (error: string) =>
    version === 2
      ? c.json({}, 402, { "PAYMENT-REQUIRED": b64encode(JSON.stringify({ ...requiredV2(c.req.url, price, payTo), error })) })
      : c.json({ x402Version: 1, error, accepts: [req] }, 402);
  const header = c.req.header(version === 2 ? "payment-signature" : "x-payment");
  if (!header) return ask402(`${version === 2 ? "PAYMENT-SIGNATURE" : "X-PAYMENT"} header is required`);

  // verify: the payment is the one asked for
  let p;
  try {
    p = parseX402Header(header);
  } catch {
    return ask402("unreadable payment header");
  }
  const a = p.payload.authorization;
  const now = Math.floor(Date.now() / 1000);
  const wrong =
    p.scheme !== "exact" ? "scheme" :
    p.x402Version !== version ? "version" :
    p.network !== (version === 2 ? networkV2 : network) ? "network" :
    a.to.toLowerCase() !== payTo.toLowerCase() ? "payTo" :
    BigInt(a.value) < price ? "amount" :
    BigInt(a.validBefore) < BigInt(now + 6) ? "expired" :
    null;
  if (wrong) return ask402(`payment does not match (${wrong})`);

  // verify the signature first, the way x402 facilitators do (viem verifyTypedData: ERC-1271 for a contract wallet)
  const sigOk = await pub
    .verifyTypedData({
      address: a.from,
      domain: { name: tokenName, version: "2", chainId: dep.chainId, verifyingContract: usdc.address },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
      signature: p.payload.signature,
    })
    .catch(() => false);
  if (!sigOk) return ask402("invalid payment signature");

  // settle: collect the USDC with the buyer's authorization (a Killswitch wallet answers through ERC-1271)
  const args = [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, p.payload.signature] as const;
  try {
    const { request } = await pub.simulateContract({ address: usdc.address, abi: MockERC20Abi, functionName: "transferWithAuthorization", args, account: seller });
    const hash = await wallet.writeContract(request);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("settlement reverted");
    const receiptHeader = b64encode(JSON.stringify({ success: true, transaction: hash, network: version === 2 ? networkV2 : network, payer: a.from }));
    c.header(version === 2 ? "PAYMENT-RESPONSE" : "X-PAYMENT-RESPONSE", receiptHeader);
    return c.json({ report: "BTC: range-bound between 61k and 66k; funding neutral; this is test data.", paidWith: hash });
  } catch (e) {
    const why = (e as Error).message.split("\n")[0];
    console.log(`[x402-seller] payment refused: ${why}`);
    return ask402(`payment refused on-chain: ${why}`);
  }
};

app.get("/report", page(PRICE, payTo));
app.get("/v2/report", page(PRICE, payTo, 2)); // the same report, sold in x402 v2
app.get("/premium", page("50", payTo));
app.get("/moved", page(PRICE, MOVED_TO));

serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () =>
  console.log(`x402 test seller on http://127.0.0.1:${port}/report  price ${PRICE} USDC  payTo ${payTo}  network ${network}`),
);
