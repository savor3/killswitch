// A throwaway test setup on any chain: a fresh owner, a protected wallet with test USDC, and one agent that may
// pay USDC within a small cap. Its settings go to a file (KS_OUT), never to the screen, for an integration to use:
//   KS_RELAY, KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY, and KS_OWNER_KEY (so a test can pause or approve).
// Off the local chain the new owner needs gas: KS_FUNDER_KEY sends it a little.
//   KS_OUT=agent.env KS_RELAY=https://usekillswitch.xyz KS_FUNDER_KEY=0x… npx tsx scripts/make-test-agent.ts
import { createPublicClient, createWalletClient, http, keccak256, parseEther, parseUnits, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readFileSync, writeFileSync } from "node:fs";
import { KillswitchAccountAbi, KillswitchFactoryAbi, MockERC20Abi } from "../shared/abi.js";
import { ANVIL_KEYS, type Deployment } from "../shared/protocol.js";

const RELAY = (process.env.KS_RELAY ?? "http://localhost:8787").replace(/\/$/, "");
const OUT = process.env.KS_OUT;
if (!OUT) throw new Error("KS_OUT (the file to write the agent's settings to) is required");
const dep: Deployment = JSON.parse(readFileSync(process.env.KS_DEPLOYMENT ?? "deployments/current.json", "utf8"));
const rpc = process.env.KS_RPC ?? dep.rpc;
const chain = { id: dep.chainId, name: `chain-${dep.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 500 });
const label = process.env.KS_LABEL ?? "Test agent";
const cap = process.env.KS_CAP ?? "5";
const cosign = process.env.KS_COSIGN ?? "2";

const ownerKey = (process.env.KS_OWNER_KEY as Hex | undefined) ?? (dep.chainId === 31337 ? ANVIL_KEYS.owner : generatePrivateKey());
const owner = privateKeyToAccount(ownerKey);
const wallet = createWalletClient({ account: owner, chain, transport: http(rpc) });
const send = async (address: Address, abi: any, functionName: string, args: unknown[]) => {
  const hash = await wallet.writeContract({ address, abi, functionName, args } as any);
  if ((await pub.waitForTransactionReceipt({ hash })).status !== "success") throw new Error(`${functionName} reverted`);
};

if (dep.chainId !== 31337 && (await pub.getBalance({ address: owner.address })) < parseEther("0.0015")) {
  if (!process.env.KS_FUNDER_KEY) throw new Error("the new owner needs gas: set KS_FUNDER_KEY");
  const funder = createWalletClient({ account: privateKeyToAccount(process.env.KS_FUNDER_KEY as Hex), chain, transport: http(rpc) });
  await pub.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: owner.address, value: parseEther("0.002") }) });
}
const cfg = await (await fetch(`${RELAY}/v1/config`)).json();
await send(dep.factory, KillswitchFactoryAbi, "createAccount", [cfg.guardian, keccak256(toHex(`test-${Date.now()}`))]);
const list = await pub.readContract({ address: dep.factory, abi: KillswitchFactoryAbi, functionName: "accountsOf", args: [owner.address] });
const account = list[list.length - 1];
const { USDC } = dep.tokens;
await send(USDC.address, MockERC20Abi, "mint", [account, parseUnits("100", USDC.decimals)]);
const sessionKey = generatePrivateKey();
const agentId = keccak256(toHex(`agent-${Date.now()}-${Math.random()}`));
await send(account, KillswitchAccountAbi, "grant", [agentId, label, privateKeyToAccount(sessionKey).address, Math.floor(Date.now() / 1000) + 7 * 86400,
  [{ target: USDC.address, selector: "0xa9059cbb" }],
  [{ token: USDC.address, maxPerPeriod: parseUnits(cap, USDC.decimals), cosignAbove: parseUnits(cosign, USDC.decimals), period: 86400 }]]);

writeFileSync(OUT, [`KS_RELAY=${RELAY}`, `KS_ACCOUNT=${account}`, `KS_AGENT_ID=${agentId}`, `KS_SESSION_KEY=${sessionKey}`, `KS_OWNER_KEY=${ownerKey}`, ""].join("\n"), { mode: 0o600 });
console.log(`wallet ${account} (owner ${owner.address}) · 100 USDC · agent "${label}": pays USDC, ${cap}/day, co-sign above ${cosign} · settings in ${OUT}`);
