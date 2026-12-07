// The Killswitch worker inside Virtuals GAME, checked on a real wallet without a GAME API key: each function is called
// the way GAME's runtime calls it (fn.execute with { arg: { value } }), and the worker's environment is what GAME's
// planner reads each step. Needs an agent's settings (scripts/make-test-agent.ts writes them) and KS_OWNER_KEY.
//   1. the worker and its four functions, as GAME sends them to its planner
//   2. the environment: limits, what is left, balances
//   3. status, then a payment within the cap: Done, paid on-chain
//   4. over the cap: Failed, nothing moves
//   5. a missing argument: Failed before anything is signed
//   6. x402 against the public x402 demo (x402 v2): a price over the agent's own limit is not paid
//   7. the owner pauses the agent: the next payment is Failed, and the environment says paused
//   node --env-file=agent.env node_modules/.bin/tsx packages/game/example/checks.ts
import { ExecutableGameFunctionStatus } from "@virtuals-protocol/game";
import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { killswitchConfigFromEnv, killswitchWorker } from "../src/index.js";

const cfg = killswitchConfigFromEnv();
const ownerKey = process.env.KS_OWNER_KEY as Hex | undefined;
if (!ownerKey) throw new Error("KS_OWNER_KEY is required (to pause the agent)");
const owner = privateKeyToAccount(ownerKey);

const results: { test: string; pass: boolean; got: string }[] = [];
const record = (test: string, pass: boolean, got: string) => {
  results.push({ test, pass, got });
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const first = (s: string) => s.split("\n")[0];

const worker = killswitchWorker(cfg);
const fns = Object.fromEntries(worker.functions.map((f) => [f.name, f]));
// exactly what GAME's runtime does with the planner's chosen action
const call = (name: string, args: Record<string, string>) =>
  fns[name].execute(Object.fromEntries(Object.entries(args).map(([k, v]) => [k, { value: v }])), (m) => console.log(`      [game log] ${m}`));

console.log(`[1] THE WORKER, as GAME's planner gets it`);
const spec = worker.functions.map((f) => f.toJSON() as any);
console.log(`   worker "${worker.name}" (${worker.id}): ${spec.map((s) => `${s.fn_name}(${s.args.map((a: any) => a.name + (a.optional ? "?" : "")).join(", ")})`).join(", ")}`);
record("Functions", ["wallet_status", "wallet_send", "wallet_swap", "wallet_pay_x402"].every((n) => spec.some((s) => s.fn_name === n)) && spec.every((s) => s.fn_description && Array.isArray(s.args)),
  `${spec.length} functions with descriptions and args`);

console.log(`\n[2] THE ENVIRONMENT GAME reads every step`);
let env = await worker.getEnvironment!();
console.log(`   ${JSON.stringify(env).slice(0, 300)}…`);
record("Environment", env.agent_state === "active" && Array.isArray(env.spending_left_this_period) && !!env.balances?.USDC,
  `state ${env.agent_state}; left: ${env.spending_left_this_period?.join(", ")}; ${env.balances?.USDC} USDC`);

console.log(`\n[3] STATUS, then 1 USDC back to the owner (within the 5 USDC cap)`);
const st = await call("wallet_status", {});
const paid = await call("wallet_send", { token: "USDC", to: owner.address, amount: "1", reason: "refund 1 USDC to the wallet owner" });
console.log(`   status → ${st.status}; send 1 → ${paid.status}: ${first(paid.feedback)} · ${paid.feedback.split("\n")[1] ?? ""}`);
record("Pay within cap", st.status === ExecutableGameFunctionStatus.Done && paid.status === ExecutableGameFunctionStatus.Done && paid.feedback.startsWith("status: confirmed"),
  `${paid.status}; ${first(paid.feedback)}`);

console.log(`\n[4] OVER THE CAP: 50 USDC`);
const big = await call("wallet_send", { token: "USDC", to: owner.address, amount: "50", reason: "move 50 USDC to the owner" });
console.log(`   ${big.status}: ${big.feedback.split("\n").slice(0, 4).join(" | ")}`);
record("Over the cap", big.status === ExecutableGameFunctionStatus.Failed && /status: (blocked|rejected)/.test(big.feedback), `${big.status}; ${first(big.feedback)}`);

console.log(`\n[5] MISSING ARGUMENT: no amount`);
const missing = await call("wallet_send", { token: "USDC", to: owner.address, reason: "pay" });
record("Missing argument", missing.status === ExecutableGameFunctionStatus.Failed && missing.feedback.includes("amount"), `${missing.status}; ${missing.feedback}`);

console.log(`\n[6] X402: the public x402 demo asks 0.01; the agent allows at most 0.001`);
const x = await call("wallet_pay_x402", { url: "https://x402.org/protected", maxAmount: "0.001", reason: "read the demo page" });
console.log(`   ${x.status}: ${first(x.feedback)}`);
record("x402 price limit", x.status === ExecutableGameFunctionStatus.Failed && /asks 0\.01 .*more than the 0\.001/.test(x.feedback), `${x.status}; ${first(x.feedback)}`);

console.log(`\n[7] PAUSED: the owner pauses the agent, then it tries 1 USDC`);
const { rpc, chainId } = await (await fetch(`${cfg.relayUrl}/v1/config`)).json();
const chain = { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc) });
const hash = await createWalletClient({ account: owner, chain, transport: http(rpc) }).writeContract({
  address: cfg.account as Address,
  abi: [{ type: "function", name: "pause", inputs: [{ name: "agentId", type: "bytes32" }], outputs: [], stateMutability: "nonpayable" }],
  functionName: "pause",
  args: [cfg.agentId],
});
await pub.waitForTransactionReceipt({ hash });
const afterPause = await call("wallet_send", { token: "USDC", to: owner.address, amount: "1", reason: "refund 1 USDC" });
env = await worker.getEnvironment!();
console.log(`   ${afterPause.status}: ${afterPause.feedback.split("\n").slice(0, 3).join(" | ")} · environment: ${env.agent_state}`);
record("Paused agent", afterPause.status === ExecutableGameFunctionStatus.Failed && /paused/i.test(String(env.agent_state)), `${afterPause.status}; ${first(afterPause.feedback)}; env ${env.agent_state}`);

console.log(`\nSUMMARY`);
for (const r of results) console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.test.padEnd(17)} ${r.got}`);
process.exit(results.every((r) => r.pass) ? 0 : 1);
