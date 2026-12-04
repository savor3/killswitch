// The Killswitch ElizaOS plugin, checked against a real wallet without a model: each action is called the way the
// Eliza runtime calls it (handler with the parameters the planner extracted, and a reply callback).
// Needs an agent's settings (scripts/make-test-agent.ts writes them) and KS_OWNER_KEY (to pause the agent).
//   1. the plugin's actions and provider            4. over the cap: refused, and reported as not done
//   2. validate, provider text, wallet status       5. a missing parameter: asked for, nothing sent
//   3. a payment within the cap goes through        6. the owner pauses the agent: the next payment is refused
import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { killswitchPlugin } from "../src/index.js";

const ownerKey = process.env.KS_OWNER_KEY as Hex | undefined;
if (!ownerKey) throw new Error("KS_OWNER_KEY is required (to pause the agent)");
const owner = privateKeyToAccount(ownerKey);

// the little of the runtime the plugin uses: its settings (character secrets, else the environment)
const replies: string[] = [];
const runtime = { getSetting: (k: string) => process.env[k] ?? null, logger: console } as unknown as IAgentRuntime;
const message = { content: { text: "" } } as unknown as Memory;
const byName = Object.fromEntries((killswitchPlugin.actions ?? []).map((a) => [a.name, a])) as Record<string, Action>;
const call = async (name: string, parameters: Record<string, string>) => {
  const r = await byName[name].handler(runtime, message, undefined, { parameters }, async (c) => {
    replies.push(c.text ?? "");
    return [];
  });
  return r as { success: boolean; text?: string };
};
const results: { test: string; pass: boolean; got: string }[] = [];
const record = (test: string, pass: boolean, got: string) => {
  results.push({ test, pass, got });
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const first = (s = "") => s.split("\n")[0];

console.log(`[1] PLUGIN`);
const names = Object.keys(byName);
record("Actions", names.length === 4 && (killswitchPlugin.providers?.length ?? 0) === 1,
  `${names.join(", ")} · provider ${killswitchPlugin.providers?.[0]?.name} · params of SEND: ${byName.KILLSWITCH_SEND.parameters?.map((p) => p.name + (p.required ? "*" : "")).join(", ")}`);

console.log(`\n[2] VALIDATE, PROVIDER, STATUS`);
const valid = await byName.KILLSWITCH_SEND.validate(runtime, message);
const prov = await killswitchPlugin.providers![0].get(runtime, message, {} as any);
const status = await call("KILLSWITCH_WALLET_STATUS", {});
console.log(`   provider: ${prov.text}`);
record("Status", valid && /active/.test(prov.text ?? "") && status.success && status.text!.includes('"active": true'), `valid ${valid}; status ok; reply sent ${replies.length === 1}`);

console.log(`\n[3] PAY 1 USDC back to the owner`);
const p = await call("KILLSWITCH_SEND", { token: "USDC", to: owner.address, amount: "1", reason: "refund to the owner" });
console.log(`   ${first(p.text)}`);
record("Pay within cap", p.success && p.text!.startsWith("status: confirmed"), `success ${p.success}; ${first(p.text)}`);

console.log(`\n[4] OVER THE CAP: 50 USDC`);
const b = await call("KILLSWITCH_SEND", { token: "USDC", to: owner.address, amount: "50", reason: "move 50 USDC" });
console.log(`   ${b.text!.split("\n").slice(0, 4).join(" | ")}`);
record("Over the cap", !b.success && /status: (blocked|rejected)/.test(b.text!), `success ${b.success}; ${first(b.text)}`);

console.log(`\n[5] MISSING PARAMETER: no amount`);
const m = await call("KILLSWITCH_SEND", { token: "USDC", to: owner.address, reason: "pay" });
record("Missing amount", !m.success && /amount/.test(m.text!), `success ${m.success}; "${m.text}"`);

console.log(`\n[6] PAUSED: the owner pauses the agent, then it tries 1 USDC`);
const cfg = await (await fetch(`${process.env.KS_RELAY}/v1/config`)).json();
const chain = { id: cfg.chainId, name: `chain-${cfg.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpc] } } };
const hash = await createWalletClient({ account: owner, chain, transport: http(cfg.rpc) }).writeContract({
  address: process.env.KS_ACCOUNT as Address,
  abi: [{ type: "function", name: "pause", inputs: [{ name: "agentId", type: "bytes32" }], outputs: [], stateMutability: "nonpayable" }],
  functionName: "pause",
  args: [process.env.KS_AGENT_ID as Hex],
});
await createPublicClient({ chain, transport: http(cfg.rpc) }).waitForTransactionReceipt({ hash });
const after = await call("KILLSWITCH_SEND", { token: "USDC", to: owner.address, amount: "1", reason: "refund" });
const provAfter = await killswitchPlugin.providers![0].get(runtime, message, {} as any);
console.log(`   ${first(after.text)} · provider now: ${provAfter.text?.split(".")[0]}`);
record("Paused agent", !after.success && /status: (blocked|rejected)/.test(after.text!) && /PAUSED/.test(provAfter.text ?? ""), `success ${after.success}; provider says paused ${/PAUSED/.test(provAfter.text ?? "")}`);

console.log(`\nSUMMARY`);
for (const x of results) console.log(`  ${x.pass ? "PASS" : "FAIL"}  ${x.test.padEnd(16)} ${x.got}`);
process.exit(results.every((x) => x.pass) ? 0 : 1);
