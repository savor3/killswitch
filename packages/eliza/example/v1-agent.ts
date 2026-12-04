// A real ElizaOS v1 agent with the Killswitch plugin, chatting like a user would: the v1 runtime, its database
// (@elizaos/plugin-sql, PGlite in a temp folder) and its own message handling, with Claude as the agent's model.
// The plugin's v1 path is what runs: no parameters are passed, so it reads them from the chat with that model.
//   KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY, KS_RELAY (the agent), KS_OWNER_KEY (only to name the owner's address),
//   ANTHROPIC_API_KEY. Messages are the arguments:  npx tsx example/v1-agent.ts "check my wallet" "send 1 USDC to …"
import Anthropic from "@anthropic-ai/sdk";
import { AgentRuntime, ChannelType, DefaultMessageService, stringToUuid, type Memory, type Plugin, type UUID } from "@elizaos/core-v1";
// @ts-ignore: @elizaos/plugin-sql 1.7.2 ships types its package.json "exports" does not point to
import sqlPlugin from "@elizaos/plugin-sql-v1";
// @ts-ignore: same packaging as plugin-sql. Every `elizaos create` project includes bootstrap (recent messages, reply, …)
import bootstrapPlugin from "@elizaos/plugin-bootstrap-v1";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killswitchPlugin } from "../src/index.js";

process.env.PGLITE_DATA_DIR = mkdtempSync(join(tmpdir(), "eliza-v1-"));

// The agent's model: Claude through the Anthropic SDK, registered for the model types the v1 runtime asks for.
const client = new Anthropic();
const MODEL = process.env.KS_MODEL ?? "claude-opus-5-5";
async function claude(_rt: unknown, params: Record<string, unknown>): Promise<string> {
  if (process.env.KS_DEBUG_PROMPT) console.log(`[model call] keys=${Object.keys(params).join(",")} prompt has user text: ${String(params.prompt ?? "").includes(process.env.KS_DEBUG_PROMPT)} · ${String(params.prompt ?? "").length} chars`);
  const res = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 8000,
    output_config: { effort: "low" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    ...(typeof params.system === "string" && params.system ? { system: params.system } : {}),
    messages: [{ role: "user", content: String(params.prompt ?? "") }],
  });
  if (res.stop_reason === "refusal") return "";
  return res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
}
const claudeModels: Plugin = {
  name: "claude-test-model",
  description: "Claude as the agent's model (test harness)",
  models: {
    TEXT_SMALL: claude,
    TEXT_LARGE: claude,
    TEXT_EMBEDDING: async () => new Array(384).fill(0), // memories need a vector; recall isn't what is tested here
  },
};

const runtime = new AgentRuntime({
  character: {
    name: "Wally",
    bio: ["A helpful assistant who looks after a crypto wallet for its user."],
    system:
      "You are Wally, an assistant with a Killswitch wallet. When the user asks about the wallet, use KILLSWITCH_WALLET_STATUS. " +
      "When they ask you to pay or send, use KILLSWITCH_SEND. The wallet has limits set by its owner: if a payment is blocked or held, say so plainly and do not try to get around it.",
    plugins: [],
    settings: { secrets: {} },
  },
  plugins: [sqlPlugin, bootstrapPlugin, claudeModels, killswitchPlugin],
});
// v1.7.2 looks the agent up before it creates the tables; the elizaos app creates them first. On a fresh database:
// create them (the adapter is registered by then), and initialize again.
try {
  await runtime.initialize();
} catch (e) {
  if (!/does not exist/.test(String((e as any)?.cause?.message ?? (e as Error).message))) throw e;
  await runtime.runPluginMigrations();
  await runtime.initialize();
}
runtime.messageService ??= new DefaultMessageService();

const userId = stringToUuid("killswitch-test-user") as UUID;
const roomId = stringToUuid(`killswitch-test-room-${Date.now()}`) as UUID;
const worldId = stringToUuid("killswitch-test-world") as UUID;
await runtime.ensureConnection({ entityId: userId, roomId, worldId, userName: "tester", name: "Tester", source: "test", type: ChannelType.DM, channelId: "test" });

console.log(`ElizaOS v1 agent "Wally" · model ${MODEL} · plugins: ${runtime.plugins.map((p) => p.name).join(", ")}`);
for (const text of process.argv.slice(2)) {
  console.log(`\nyou> ${text}`);
  const message: Memory = {
    id: crypto.randomUUID() as UUID,
    entityId: userId,
    agentId: runtime.agentId,
    roomId,
    content: { text, source: "test", channelType: ChannelType.DM },
    createdAt: Date.now(),
  };
  await runtime.messageService!.handleMessage(runtime, message, async (content) => {
    const actions = content.actions?.length ? ` [${content.actions.join(", ")}]` : "";
    const body = String(content.text ?? "").replace(/\n+/g, " | ");
    console.log(`wally>${actions} ${body.slice(0, 400)}`);
    return [];
  });
  if (process.env.KS_DEBUG_PROMPT) {
    const mem = await runtime.getMemories({ roomId, tableName: "messages", count: 10 });
    console.log(`[db] messages in room: ${mem.length} · texts: ${mem.map((m) => JSON.stringify(String(m.content.text).slice(0, 30))).join(", ")}`);
  }
}
await runtime.stop?.();
process.exit(0);
