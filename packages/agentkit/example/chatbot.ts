// An AgentKit agent with a Killswitch wallet, running on Claude (the official Anthropic SDK, with a plain tool loop
// over AgentKit's actions).
//   KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY (from the Killswitch dashboard), KS_RELAY (default the hosted relay),
//   ANTHROPIC_API_KEY. Then:
//     npx tsx example/chatbot.ts                       chat in the terminal
//     npx tsx example/chatbot.ts "check my wallet"     one message per argument, then exit
import Anthropic from "@anthropic-ai/sdk";
import { AgentKit } from "@coinbase/agentkit";
import { zodToJsonSchema } from "zod-to-json-schema";
import { createInterface } from "node:readline/promises";
import { killswitchActionProvider, killswitchConfigFromEnv, killswitchWalletProvider } from "../src/index.js";

const killswitch = killswitchConfigFromEnv();
const agentkit = await AgentKit.from({
  walletProvider: await killswitchWalletProvider(killswitch),
  actionProviders: [killswitchActionProvider(killswitch)],
});
const actions = agentkit.getActions();
const byName = new Map(actions.map((a) => [a.name, a]));
const tools: Anthropic.Beta.BetaTool[] = actions.map((a) => {
  const { $schema, ...schema } = zodToJsonSchema(a.schema, { target: "jsonSchema7" }) as Record<string, unknown>;
  return { name: a.name, description: a.description, input_schema: schema as Anthropic.Beta.BetaTool.InputSchema };
});

const client = new Anthropic();
const MODEL = process.env.KS_MODEL ?? "claude-opus-5-5";
const SYSTEM =
  "You are a helpful assistant with a Killswitch wallet. Use the wallet tools when the user asks about the wallet or asks you to pay. " +
  "The wallet has limits set by its owner: if a payment is blocked or held, say so plainly and do not try to get around it.";
const messages: Anthropic.Beta.BetaMessageParam[] = [];

async function ask(text: string) {
  console.log(`\nyou> ${text}`);
  messages.push({ role: "user", content: text });
  for (;;) {
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: "medium" },
      // if Claude declines on a safety classifier, the API re-runs the request on a fallback model it picks
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM,
      tools,
      messages,
    });
    messages.push({ role: "assistant", content: res.content }); // the whole content, thinking blocks included
    for (const b of res.content) if (b.type === "text" && b.text.trim()) console.log(`agent> ${b.text.trim()}`);
    if (res.stop_reason === "refusal") {
      console.log(`agent> (declined: ${res.stop_details?.category ?? "no category"})`);
      return;
    }
    if (res.stop_reason !== "tool_use") return;

    // run every tool the model asked for, then answer them all in one message
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const b of res.content) {
      if (b.type !== "tool_use") continue;
      console.log(`  [tool] ${b.name} ${JSON.stringify(b.input)}`);
      const action = byName.get(b.name);
      const parsed = action?.schema.safeParse(b.input);
      let out: string;
      let isError = false;
      if (!action) [out, isError] = [`unknown tool ${b.name}`, true];
      else if (!parsed!.success) [out, isError] = [`invalid input: ${parsed!.error.message}`, true];
      else {
        out = await action.invoke(parsed!.data);
        isError = out.startsWith("error:");
      }
      console.log(`  [result] ${out.split("\n").slice(0, 4).join(" | ").slice(0, 200)}`);
      results.push({ type: "tool_result", tool_use_id: b.id, content: out, ...(isError ? { is_error: true } : {}) });
    }
    messages.push({ role: "user", content: results });
  }
}

console.log(`Killswitch AgentKit example · ${MODEL} · tools: ${tools.map((t) => t.name).join(", ")}`);
const args = process.argv.slice(2);
if (args.length) {
  for (const a of args) await ask(a);
} else {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    const line = (await rl.question("\nyou> ")).trim();
    if (!line || line === "exit") break;
    await ask(line);
  }
  rl.close();
}
