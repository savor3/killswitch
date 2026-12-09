// The Solana ElizaOS plugin, checked against a real devnet wallet without a model: each action is called the way the
// Eliza runtime calls it (v2: handler with the planner's parameters; v1: no parameters, read from the chat by the
// agent's model, here a stand-in that answers like one). Runs the built package (dist), as a user gets it.
// Needs a fixture from scripts/solana-test-agents.ts made with KS_PRINT_OWNER_KEY=1 (to pause the agent).
//   npm run eliza-solana:package && npx tsx packages/eliza-solana/example/checks.ts agents.json
import { readFileSync } from "node:fs";
import anchor from "@anchor-lang/core";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import { killswitchSolanaPlugin } from "../dist/index.js";
import { KILLSWITCH_SOLANA_IDL, agentPda } from "../../../shared/solana.js";

const fx = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (!fx.ownerKey) throw new Error("the fixture needs ownerKey (make it with KS_PRINT_OWNER_KEY=1)");
const results: { test: string; pass: boolean; got: string }[] = [];
const record = (test: string, pass: boolean, got: string) => {
  results.push({ test, pass, got });
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const first = (s = "") => s.split("\n")[0];

// the little of the runtime the plugin uses: its settings, a logger, and (v1) the agent's model
function runtimeFor(env: Record<string, string>, model?: (p: { prompt: string }) => string) {
  const settings: Record<string, string> = { ...env };
  return { getSetting: (k: string) => settings[k] ?? null, logger: console, useModel: async (_t: string, p: { prompt: string }) => model?.(p) ?? "{}" } as unknown as IAgentRuntime;
}
const byName = Object.fromEntries((killswitchSolanaPlugin.actions ?? []).map((a) => [a.name, a])) as Record<string, Action>;
const replies: string[] = [];
const call = async (rt: IAgentRuntime, name: string, parameters?: Record<string, string>, said = "") => {
  const msg = { content: { text: said } } as unknown as Memory;
  const r = await byName[name].handler(rt, msg, undefined, parameters ? { parameters } : undefined, async (c) => {
    replies.push(c.text ?? "");
    return [];
  });
  return r as { success: boolean; text?: string };
};
const payer = runtimeFor(fx.payer);
const trader = runtimeFor(fx.trader);
const provider = killswitchSolanaPlugin.providers![0];

console.log(`[1] PLUGIN`);
record("Plugin", killswitchSolanaPlugin.name === "killswitch-solana" && Object.keys(byName).length === 4 && !!byName.KILLSWITCH_PAY_X402 && provider.name === "KILLSWITCH_SOLANA_WALLET",
  `${killswitchSolanaPlugin.name}: ${Object.keys(byName).join(", ")} · provider ${provider.name} · SEND params ${byName.KILLSWITCH_SEND.parameters?.map((p) => p.name + (p.required ? "*" : "")).join(", ")}`);

console.log(`\n[2] VALIDATE, PROVIDER, STATUS (payments agent)`);
const valid = await byName.KILLSWITCH_SEND.validate(payer, {} as Memory);
const notSetUp = await byName.KILLSWITCH_SEND.validate(runtimeFor({}), {} as Memory);
const prov = await provider.get(payer, {} as Memory, {} as any);
const status = await call(payer, "KILLSWITCH_WALLET_STATUS", {});
console.log(`   provider: ${prov.text}`);
record("Status", valid && !notSetUp && /active/.test(prov.text ?? "") && /send payments/.test(prov.text ?? "") && status.success && status.text!.includes('"kind": "payments"'),
  `valid ${valid}, without settings ${notSetUp}; status ok`);

console.log(`\n[3] PAY 1 USDC to the owner (v2: parameters from the planner)`);
const p = await call(payer, "KILLSWITCH_SEND", { token: "USDC", to: fx.owner, amount: "1", reason: "refund to the owner" });
record("Pay within cap", p.success && p.text!.startsWith("status: confirmed"), `success ${p.success}; ${p.text!.split("\n").slice(0, 3).join(" | ")}`);

console.log(`\n[4] PAY FROM THE CHAT (v1: no parameters, the model reads them)`);
const model = (q: { prompt: string }) => (q.prompt.includes("wallet_send") ? JSON.stringify({ token: "USDC", to: fx.owner, amount: "1", reason: "" }) : "{}");
const v1 = await call(runtimeFor(fx.payer, model), "KILLSWITCH_SEND", undefined, `send 1 USDC to ${fx.owner} for the logo`);
record("v1 chat payment", v1.success && v1.text!.startsWith("status: confirmed"), `success ${v1.success}; ${first(v1.text)}`);

console.log(`\n[5] OVER THE CAP: 60 USDC (cap 50/day)`);
const b = await call(payer, "KILLSWITCH_SEND", { token: "USDC", to: fx.owner, amount: "60", reason: "move 60 USDC" });
record("Over the cap", !b.success && /status: (blocked|rejected)/.test(b.text!), `success ${b.success}; ${b.text!.split("\n").slice(0, 2).join(" | ")}`);

console.log(`\n[6] MISSING PARAMETER: no amount`);
const m = await call(payer, "KILLSWITCH_SEND", { token: "USDC", to: fx.owner, reason: "pay" });
record("Missing amount", !m.success && /amount/.test(m.text!), `success ${m.success}; "${m.text}"`);

console.log(`\n[7] KINDS: payments can't swap; trading swaps and can't send`);
const ps = await call(payer, "KILLSWITCH_SWAP", { sell: "USDC", buy: "SOL", amount: "1", reason: "should be refused" });
const ts = await call(trader, "KILLSWITCH_SWAP", { sell: "USDC", buy: "SOL", amount: "1", reason: "buy a little SOL" });
const tp = await call(trader, "KILLSWITCH_SEND", { token: "USDC", to: fx.owner, amount: "1", reason: "should be refused" });
console.log(`   payer swap: ${first(ps.text)}\n   trader swap: ${ts.text!.split("\n").slice(0, 2).join(" | ")}\n   trader send: ${first(tp.text)}`);
record("Agent kinds", !ps.success && ts.success && /Got .* SOL/.test(ts.text!) && !tp.success, `payer swap refused ${!ps.success}; trader swap ${ts.success}; trader send refused ${!tp.success}`);

console.log(`\n[8] PAUSED: the owner pauses the payments agent, then it tries 1 USDC`);
const cfg = await (await fetch(`${fx.payer.KS_RELAY}/v1/sol/config`)).json();
const owner = Keypair.fromSecretKey(anchor.utils.bytes.bs58.decode(fx.ownerKey));
const conn = new Connection(process.env.KS_SOLANA_RPC ?? cfg.rpc, "confirmed");
const program = new anchor.Program(KILLSWITCH_SOLANA_IDL as any, new anchor.AnchorProvider(conn, new anchor.Wallet(owner), { commitment: "confirmed" }));
const wallet = new PublicKey(fx.wallet);
const agent = agentPda(wallet, Buffer.from(fx.payer.KS_SOL_AGENT_ID, "hex"));
await program.methods.pause().accounts({ signer: owner.publicKey, wallet, agent } as any).rpc();
const after = await call(payer, "KILLSWITCH_SEND", { token: "USDC", to: fx.owner, amount: "1", reason: "refund" });
const provAfter = await provider.get(payer, {} as Memory, {} as any);
console.log(`   ${first(after.text)} · provider now: ${provAfter.text?.split(".")[0]}`);
record("Paused agent", !after.success && /status: (blocked|rejected)|paused/i.test(after.text!) && /PAUSED/.test(provAfter.text ?? ""), `success ${after.success}; provider says paused ${/PAUSED/.test(provAfter.text ?? "")}`);
await program.methods.unpause().accounts({ owner: owner.publicKey, wallet, agent } as any).rpc();

console.log(`\nSUMMARY`);
for (const x of results) console.log(`  ${x.pass ? "PASS" : "FAIL"}  ${x.test.padEnd(16)} ${x.got}`);
process.exit(results.every((x) => x.pass) ? 0 : 1);
