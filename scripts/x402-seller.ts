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
import { ANVIL_KEYS, X402_NETWORKS, parseX402Header, type Deployment, type X402Requirement } from "../shared/protocol.js";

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

const page = (priceText: string, to: `0x${string}`) => async (c: any) => {
  const price = parseUnits(priceText, usdc.decimals);
  const payTo = to;
  const req = requirement(c.req.url, price, payTo);
  const header = c.req.header("x-payment");
  if (!header) return c.json({ x402Version: 1, error: "X-PAYMENT header is required", accepts: [req] }, 402);

  // verify: the payment is the one asked for
  let p;
  try {
    p = parseX402Header(header);
  } catch {
    return c.json({ x402Version: 1, error: "unreadable X-PAYMENT", accepts: [req] }, 402);
  }
  const a = p.payload.authorization;
  const now = Math.floor(Date.now() / 1000);
  const wrong =
    p.scheme !== "exact" ? "scheme" :
    p.network !== network ? "network" :
    a.to.toLowerCase() !== payTo.toLowerCase() ? "payTo" :
    BigInt(a.value) < price ? "amount" :
    BigInt(a.validBefore) < BigInt(now + 6) ? "expired" :
    null;
  if (wrong) return c.json({ x402Version: 1, error: `payment does not match (${wrong})`, accepts: [req] }, 402);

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
  if (!sigOk) return c.json({ x402Version: 1, error: "invalid payment signature", accepts: [req] }, 402);

  // settle: collect the USDC with the buyer's authorization (a Killswitch wallet answers through ERC-1271)
  const args = [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, p.payload.signature] as const;
  try {
    const { request } = await pub.simulateContract({ address: usdc.address, abi: MockERC20Abi, functionName: "transferWithAuthorization", args, account: seller });
    const hash = await wallet.writeContract(request);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("settlement reverted");
    c.header("X-PAYMENT-RESPONSE", btoa(JSON.stringify({ success: true, transaction: hash, network, payer: a.from })));
    return c.json({ report: "BTC: range-bound between 61k and 66k; funding neutral; this is test data.", paidWith: hash });
  } catch (e) {
    const why = (e as Error).message.split("\n")[0];
    console.log(`[x402-seller] payment refused: ${why}`);
    return c.json({ x402Version: 1, error: `payment refused on-chain: ${why}`, accepts: [req] }, 402);
  }
};

app.get("/report", page(PRICE, payTo));
app.get("/premium", page("50", payTo));
app.get("/moved", page(PRICE, MOVED_TO));

serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () =>
  console.log(`x402 test seller on http://127.0.0.1:${port}/report  price ${PRICE} USDC  payTo ${payTo}  network ${network}`),
);
