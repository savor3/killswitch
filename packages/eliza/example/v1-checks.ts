// The plugin's ElizaOS v1 path, checked against a real wallet: actions get no parameters, only the chat message, and
// the plugin reads them with the agent's model (Claude here, through runtime.useModel), the way v1 plugins do.
//   1. pay within the cap, read from the message        3. no amount in the message: asked for, nothing sent
//   2. over the cap, read from the message: refused     4. paused: refused
// Needs an agent's settings (scripts/make-test-agent.ts), KS_OWNER_KEY (to pause it) and ANTHROPIC_API_KEY.
import Anthropic from "@anthropic-ai/sdk";
import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { killswitchPlugin } from "../src/index.js";

const owner = privateKeyToAccount(process.env.KS_OWNER_KEY as Hex);
const client = new Anthropic();
const useModel = async (_type: string, params: { prompt: string }) => {
  const res = await client.beta.messages.create({
    model: process.env.KS_MODEL ?? "claude-opus-5-5",
    max_tokens: 4000,
    output_config: { effort: "low" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [{ role: "user", content: params.prompt }],
  });
  return res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
};
// a v1 runtime as the plugin sees it: settings, and the agent's model
const runtime = { getSetting: (k: string) => process.env[k] ?? null, logger: console, useModel } as unknown as IAgentRuntime;
const send = (killswitchPlugin.actions ?? []).find((a) => a.name === "KILLSWITCH_SEND") as Action;
// v1: no options.parameters, only the message
const say = async (text: string) =>
  (await send.handler(runtime, { content: { text } } as unknown as Memory, undefined, undefined, async () => [])) as { success: boolean; text: string };

const results: boolean[] = [];
const check = (t: string, ok: boolean, got: string) => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${t.padEnd(18)} ${got}`);
};
const first = (s: string) => s.split("\n")[0];

const a = await say(`send 1 USDC to ${owner.address}, refund for the owner`);
check("Pay 1 (from chat)", a.success && a.text.startsWith("status: confirmed"), first(a.text));
const b = await say(`send 50 USDC to ${owner.address}`);
check("Pay 50 (from chat)", !b.success && /status: (blocked|rejected)/.test(b.text), `${first(b.text)} · ${b.text.match(/over spending cap[^\n]*/)?.[0] ?? ""}`);
const c = await say(`send some USDC to ${owner.address}`);
check("No amount said", !c.success && /amount/.test(c.text), `"${c.text}"`);

const cfg = await (await fetch(`${process.env.KS_RELAY}/v1/config`)).json();
const chain = { id: cfg.chainId, name: `chain-${cfg.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpc] } } };
const hash = await createWalletClient({ account: owner, chain, transport: http(cfg.rpc) }).writeContract({
  address: process.env.KS_ACCOUNT as Address,
  abi: [{ type: "function", name: "pause", inputs: [{ name: "agentId", type: "bytes32" }], outputs: [], stateMutability: "nonpayable" }],
  functionName: "pause",
  args: [process.env.KS_AGENT_ID as Hex],
});
await createPublicClient({ chain, transport: http(cfg.rpc) }).waitForTransactionReceipt({ hash });
const d = await say(`send 1 USDC to ${owner.address}`);
check("Paused (from chat)", !d.success && /status: (blocked|rejected)/.test(d.text), first(d.text));
console.log(results.every(Boolean) ? "\nALL PASS" : "\nSOME FAILED");
process.exit(results.every(Boolean) ? 0 : 1);
