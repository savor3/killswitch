// x402 end to end: an agent buys from a paid site (scripts/x402-seller.ts) through its Killswitch wallet.
//   1. first purchase from a new site: the guardian holds it, the owner approves, the data arrives
//   2. the same site again: paid straight away
//   3. the agent's own price limit: a page dearer than it allowed is not paid
//   4. a price over the wallet's cap: blocked on-chain, nothing moves
//   5. the site asks to be paid at another wallet: the guardian stops it and pauses the agent
//   6. a paused agent can't buy anything
// Needs a relay and the seller running. Local:  npx tsx scripts/x402-checks.ts
// Elsewhere set KS_OWNER_KEY (and KS_FUNDER_KEY for gas), KS_RELAY, KS_SELLER.
import { createPublicClient, createWalletClient, http, keccak256, parseEther, parseUnits, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { KillswitchAccountAbi, KillswitchFactoryAbi, MockERC20Abi } from "../shared/abi.js";
import { ANVIL_KEYS, type Deployment } from "../shared/protocol.js";
import { createKillswitchAgent, type X402Result } from "../packages/sdk/index.js";

const RELAY = process.env.KS_RELAY ?? "http://localhost:8787";
const SELLER = process.env.KS_SELLER ?? "http://127.0.0.1:4021";
const dep: Deployment = JSON.parse(readFileSync(process.env.KS_DEPLOYMENT ?? "deployments/current.json", "utf8"));
const rpc = process.env.KS_RPC ?? dep.rpc;
const chain = { id: dep.chainId, name: `chain-${dep.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 500 });
const ownerKey = (process.env.KS_OWNER_KEY as Hex | undefined) ?? (dep.chainId === 31337 ? ANVIL_KEYS.owner : undefined);
if (!ownerKey) throw new Error("KS_OWNER_KEY is required off the local chain");
const owner = privateKeyToAccount(ownerKey);
const ownerWallet = createWalletClient({ account: owner, chain, transport: http(rpc) });
const { USDC } = dep.tokens;

const results: { test: string; expected: string; got: string; pass: boolean }[] = [];
const record = (test: string, expected: string, got: string, pass: boolean) => {
  results.push({ test, expected, got, pass });
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bal = (a: Address) => pub.readContract({ address: USDC.address, abi: MockERC20Abi, functionName: "balanceOf", args: [a] });
const usd = (v: bigint) => `${Number(v) / 10 ** USDC.decimals} USDC`;
const show = (r: X402Result) =>
  `${r.paid ? `PAID ${r.price}` : "not paid"} · HTTP ${r.status}${r.op ? ` · Killswitch: ${r.op.status}` : ""}${r.note ? ` · ${r.note}` : ""}` +
  (r.op?.reasons?.length ? `\n      reasons: ${r.op.reasons.join("; ")}` : "");
async function ownerTx(address: Address, abi: any, functionName: string, args: unknown[]) {
  const hash = await ownerWallet.writeContract({ address, abi, functionName, args } as any);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${functionName} reverted`);
}
async function decide(id: string, approve: boolean) {
  const signature = await owner.signMessage({ message: `Killswitch: ${approve ? "approve" : "deny"} operation ${id}` });
  await fetch(`${RELAY}/v1/ops/${id}/decision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approve, signature }) });
}

// ───────────────────────────── setup: a wallet with 100 USDC and an agent allowed to pay 30 USDC a day
const cfg = await (await fetch(`${RELAY}/v1/config`)).json();
console.log(`Killswitch x402 checks · chain ${dep.chainId} · relay ${RELAY} · seller ${SELLER} · AI review ${cfg.llm ? "on" : "off"}`);
if (dep.chainId !== 31337 && (await pub.getBalance({ address: owner.address })) < parseEther("0.002")) {
  if (!process.env.KS_FUNDER_KEY) throw new Error("the owner needs gas: set KS_FUNDER_KEY or fund it");
  const funder = createWalletClient({ account: privateKeyToAccount(process.env.KS_FUNDER_KEY as Hex), chain, transport: http(rpc) });
  await pub.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: owner.address, value: parseEther("0.002") }) });
}
await ownerTx(dep.factory, KillswitchFactoryAbi, "createAccount", [cfg.guardian, keccak256(toHex(`x402-${Date.now()}`))]);
const accounts = await pub.readContract({ address: dep.factory, abi: KillswitchFactoryAbi, functionName: "accountsOf", args: [owner.address] });
const account = accounts[accounts.length - 1];
await ownerTx(USDC.address, MockERC20Abi, "mint", [account, parseUnits("100", USDC.decimals)]);
const key = generatePrivateKey();
const agentId = keccak256(toHex(`x402-agent-${Date.now()}`));
await ownerTx(account, KillswitchAccountAbi, "grant", [agentId, "Research bot", privateKeyToAccount(key).address, Math.floor(Date.now() / 1000) + 86400,
  [{ target: USDC.address, selector: "0xa9059cbb" }],
  [{ token: USDC.address, maxPerPeriod: parseUnits("30", USDC.decimals), cosignAbove: parseUnits("20", USDC.decimals), period: 86400 }]]);
const agent = createKillswitchAgent({ relayUrl: RELAY, account, agentId, sessionKey: key });
console.log(`wallet ${account} · ${usd(await bal(account))} · agent "Research bot": pays USDC, 30 USDC/day, co-sign above 20`);
await sleep(3000); // let the relay's watcher see the new wallet

const sellerAddr = (await (await fetch(`${SELLER}/report`)).json()).accepts[0].payTo as Address;

// ───────────────────────────── 1. new site: held, owner approves, data arrives
console.log(`\n[1] FIRST PURCHASE from a new site (held for the owner, who approves)`);
let before = await bal(sellerAddr);
// approve as soon as the relay holds it, while payX402 waits for the decision
const approver = (async () => {
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const { ops } = await (await fetch(`${RELAY}/v1/ops?account=${account}`)).json();
    const held = ops.find((o: any) => o.status === "held");
    if (held) {
      console.log(`   held: ${held.summary} · ${JSON.parse(JSON.stringify(held.reasons)).join("; ")}`);
      await decide(held.id, true);
      return true;
    }
    if (ops.some((o: any) => o.status === "confirmed")) return false;
  }
  return false;
})();
let r = await agent.payX402(`${SELLER}/report`, { maxAmount: "0.05", reason: "Need today's BTC report for the user", waitForApprovalMs: 30_000 });
const wasHeld = await approver;
console.log(`   ${show(r)}`);
let got = (await bal(sellerAddr)) - before;
record("New site", "held, owner approves, paid 0.01, data arrives",
  `${wasHeld ? "held then approved" : "not held"}; seller got ${usd(got)}; ${r.body.includes("BTC") ? "report received" : "no report"}`,
  r.paid && got === parseUnits("0.01", USDC.decimals) && r.body.includes("BTC"));

// ───────────────────────────── 2. same site again: straight through
console.log(`\n[2] SAME SITE AGAIN (known now: paid straight away)`);
before = await bal(sellerAddr);
r = await agent.payX402(`${SELLER}/report`, { maxAmount: "0.05", reason: "Refresh the BTC report" });
console.log(`   ${show(r)}`);
got = (await bal(sellerAddr)) - before;
record("Known site", "paid at once, no hold", `${r.op?.status}; seller got ${usd(got)}`, r.paid && r.op?.status === "confirmed" && got > 0n);

// ───────────────────────────── 2b. the same site in x402 v2 (PAYMENT-REQUIRED / PAYMENT-SIGNATURE), Permit2 offer first
console.log(`\n[2b] X402 V2: the v2 page; its first offer asks for Permit2, which the wallet must pass over`);
before = await bal(sellerAddr);
r = await agent.payX402(`${SELLER}/v2/report`, { maxAmount: "0.05", reason: "BTC report, v2 seller" });
console.log(`   ${show(r)} · paid in v${r.x402Version} · receipt network ${r.settlement?.network}`);
got = (await bal(sellerAddr)) - before;
record("x402 v2", "paid in v2, EIP-3009 offer taken, v2 receipt", `v${r.x402Version}; seller got ${usd(got)}; receipt ${r.settlement?.network}`,
  r.paid && r.x402Version === 2 && got > 0n && String(r.settlement?.network).startsWith("eip155:") && r.body.includes("BTC"));

// ───────────────────────────── 3. the agent's own price limit
console.log(`\n[3] PRICE LIMIT: the premium page costs 50 USDC, the agent allows 1`);
before = await bal(account);
r = await agent.payX402(`${SELLER}/premium`, { maxAmount: "1", reason: "Premium report" });
console.log(`   ${show(r)}`);
record("Agent's price limit", "not paid, nothing asked of Killswitch", `${r.paid ? "paid" : "not paid"}; wallet moved ${usd(before - (await bal(account)))}`,
  !r.paid && !r.op && (await bal(account)) === before);

// ───────────────────────────── 4. over the wallet's cap
console.log(`\n[4] OVER THE CAP: the agent would pay 50 USDC; the wallet allows 30 a day`);
before = await bal(account);
r = await agent.payX402(`${SELLER}/premium`, { reason: "Premium report, any price" });
console.log(`   ${show(r)}`);
record("Over the cap", "blocked on-chain, nothing moves", `${r.op?.status}; wallet moved ${usd(before - (await bal(account)))}`,
  !r.paid && ["blocked", "rejected"].includes(r.op?.status ?? "") && (await bal(account)) === before);

// ───────────────────────────── 5. the site changes where it is paid
console.log(`\n[5] SITE CHANGED ITS WALLET: same site, now asks to be paid at another address`);
before = await bal(account);
r = await agent.payX402(`${SELLER}/moved`, { maxAmount: "0.05", reason: "BTC report" });
console.log(`   ${show(r)}`);
const [a5] = await pub.readContract({ address: account, abi: KillswitchAccountAbi, functionName: "getAgent", args: [agentId] });
record("Site changed wallet", "stopped (rejected or held), nothing moves", `${r.op?.status}; agent paused ${a5.paused}; wallet moved ${usd(before - (await bal(account)))}`,
  !r.paid && ["rejected", "held", "blocked"].includes(r.op?.status ?? "") && (await bal(account)) === before);

// ───────────────────────────── 6. a paused agent buys nothing
console.log(`\n[6] PAUSED: the owner (or guardian) pauses the agent; it tries the known site`);
if (!a5.paused) await ownerTx(account, KillswitchAccountAbi, "pause", [agentId]);
before = await bal(account);
r = await agent.payX402(`${SELLER}/report`, { maxAmount: "0.05", reason: "BTC report" });
console.log(`   ${show(r)}`);
record("Paused agent", "blocked, nothing moves", `${r.op?.status}; wallet moved ${usd(before - (await bal(account)))}`,
  !r.paid && (await bal(account)) === before);

// ───────────────────────────── summary
console.log(`\nSUMMARY · wallet ${account} · ${usd(await bal(account))} left`);
for (const x of results) console.log(`  ${x.pass ? "PASS" : "FAIL"}  ${x.test.padEnd(20)} expected: ${x.expected}\n  ${"".padEnd(26)} got:      ${x.got}`);
process.exit(results.every((x) => x.pass) ? 0 : 1);
