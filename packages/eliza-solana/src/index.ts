// Killswitch for ElizaOS on Solana: a plugin that gives an Eliza agent a Solana wallet it can only spend inside the
// owner's on-chain limits. The agent holds a scoped session key; every action goes through the Killswitch relay and
// guardian, and the Killswitch program enforces the caps whatever the agent is told. (Base: killswitch-eliza.)
//
//   character: { plugins: ["killswitch-eliza-solana", …], settings: { secrets: { KS_SOL_WALLET, KS_SOL_AGENT_ID, KS_SOL_SESSION_KEY } } }
//   or in code: plugins: [killswitchSolanaPlugin]
import type { Action, ActionParameter, ActionResult, IAgentRuntime, Memory, Plugin, Provider } from "@elizaos/core";
import { createKillswitchSolanaAgent } from "../../sdk/solana.js";
import { SOLANA_ACTIONS, solanaWalletActions } from "../../sdk/solana-actions.js";
import type { ActionSpec } from "../../sdk/actions.js";

/** The agent's settings, as the Killswitch Solana app shows them when the agent is created. */
export type KillswitchSolanaConfig = { relayUrl: string; wallet: string; agentId: string; sessionKey: string };

const SETTINGS = ["KS_SOL_WALLET", "KS_SOL_AGENT_ID", "KS_SOL_SESSION_KEY"] as const;
type Key = keyof typeof SOLANA_ACTIONS;

/** The settings from the character (secrets or settings) or the environment. Null while any is missing. */
function configOf(runtime: IAgentRuntime): KillswitchSolanaConfig | null {
  const get = (k: string) => {
    const v = runtime.getSetting(k) ?? process.env[k];
    return typeof v === "string" && v ? v : null;
  };
  const [wallet, agentId, sessionKey] = SETTINGS.map(get);
  if (!wallet || !agentId || !sessionKey) return null;
  return { relayUrl: get("KS_RELAY") ?? "https://usekillswitch.xyz", wallet, agentId, sessionKey };
}

// one Killswitch agent per Eliza runtime, made on first use
const bound = new WeakMap<IAgentRuntime, ReturnType<typeof solanaWalletActions>>();
function actionsFor(runtime: IAgentRuntime) {
  let a = bound.get(runtime);
  if (!a) {
    const cfg = configOf(runtime);
    if (!cfg) throw new Error(`Killswitch is not set up: ${SETTINGS.join(", ")} are needed (copy them from the Killswitch Solana app)`);
    a = solanaWalletActions(createKillswitchSolanaAgent(cfg));
    bound.set(runtime, a);
  }
  return a;
}

const parametersOf = (spec: ActionSpec): ActionParameter[] =>
  Object.entries(spec.fields).map(([name, f]) => ({ name, description: f.description, required: !f.optional, schema: { type: "string" } }));

/** A result the wallet refused or that failed: the agent must not treat it as done. */
const refused = (text: string) => text.startsWith("error:") || /^status: (blocked|rejected|failed|denied)/m.test(text);

/**
 * ElizaOS v1 passes an action no parameters: the plugin asks the agent's own model to read them from the message,
 * the way v1 plugins do. It is told to leave out anything the user did not say, never to guess an address or an
 * amount; whatever is missing is asked for, and nothing is sent. (ElizaOS v2 fills the parameters itself.)
 */
async function paramsFromChat(runtime: IAgentRuntime, message: Memory, state: unknown, spec: ActionSpec): Promise<Record<string, string>> {
  const fields = Object.entries(spec.fields);
  if (!fields.length) return {};
  const said = String((message as any)?.content?.text ?? "");
  const recent = String((state as any)?.values?.recentMessages ?? "").slice(-3000);
  const prompt = [
    `Read the parameters of the Solana wallet action "${spec.name}" from the user's latest message.`,
    "",
    "Fields:",
    ...fields.map(([k, f]) => `- ${k}${f.optional ? " (optional)" : ""}: ${f.description}`),
    "",
    recent ? `Recent conversation:\n${recent}\n` : "",
    `User's latest message:\n${said}`,
    "",
    "Answer with only one JSON object with exactly these keys and string values. Use an empty string for anything the",
    "user did not say. Never guess or invent an address or an amount; copy them exactly as the user wrote them.",
    "Only `reason` may be written in your own words: the purpose the user gave, or else a short summary of their request.",
  ].join("\n");
  const out = String(await (runtime as any).useModel("TEXT_SMALL", { prompt }));
  const json = out.match(/\{[\s\S]*\}/)?.[0];
  let parsed: Record<string, unknown> = {};
  try {
    parsed = json ? JSON.parse(json) : {};
  } catch {
    parsed = {};
  }
  const params: Record<string, string> = Object.fromEntries(
    fields.map(([k]) => [k, parsed[k] == null ? "" : String(parsed[k]).trim()] as const).filter(([, v]) => v !== ""),
  );
  // the reason only describes the request (for the guardian and the activity list): the user's own words will do
  if ("reason" in spec.fields && !params.reason && said.trim()) params.reason = said.trim().slice(0, 300);
  return params;
}

function walletAction(key: Key, name: string, similes: string[], examples: [string, string][]): Action {
  const spec: ActionSpec = SOLANA_ACTIONS[key];
  return {
    name,
    similes,
    description: spec.description,
    parameters: parametersOf(spec),
    validate: async (runtime) => configOf(runtime) !== null,
    handler: async (runtime, message, state, options, callback): Promise<ActionResult> => {
      // v2: the planner's parameters; v1: none are passed, so they are read from the message
      const given = (options as { parameters?: Record<string, unknown> } | undefined)?.parameters;
      const params = (given ?? (await paramsFromChat(runtime, message, state, spec))) as Record<string, string>;
      const missing = Object.entries(spec.fields).filter(([k, f]) => !f.optional && !params[k]).map(([k]) => k);
      if (missing.length) {
        const text = `I need ${missing.join(", ")} to do that.`;
        await callback?.({ text, actions: [name] });
        return { success: false, text };
      }
      const run = actionsFor(runtime);
      const text =
        key === "status" ? await run.status()
        : key === "send" ? await run.send(params as any)
        : key === "swap" ? await run.swap(params as any)
        : await run.payX402(params as any);
      await callback?.({ text, actions: [name] });
      return { success: !refused(text), text, data: { killswitch: key, network: "solana" } };
    },
    examples: examples.map(([user, agent]) => [
      { name: "{{user}}", content: { text: user } },
      { name: "{{agent}}", content: { text: agent, actions: [name] } },
    ]),
  };
}

export const walletStatusAction = walletAction("status", "KILLSWITCH_WALLET_STATUS", ["CHECK_WALLET", "WALLET_BALANCE", "SPENDING_LIMITS"], [
  ["check my wallet", "Checking the wallet and its limits."],
  ["how much can you still spend today?", "Let me look at the caps."],
]);
export const sendAction = walletAction("send", "KILLSWITCH_SEND", ["SEND_TOKENS", "PAY", "TRANSFER"], [
  ["send 5 USDC to 9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin for the design invoice", "Sending 5 USDC, within the wallet's limits."],
]);
export const swapAction = walletAction("swap", "KILLSWITCH_SWAP", ["SWAP_TOKENS", "TRADE", "BUY_TOKEN"], [
  ["swap 10 USDC to SOL", "Swapping 10 USDC to SOL at the current price."],
]);

export const payX402Action = walletAction("payX402", "KILLSWITCH_PAY_X402", ["PAY_API", "BUY_DATA", "X402_PAYMENT"], [
  ["get the report from https://api.example.com/report, pay up to 0.10", "Fetching it, paying the site's price if the wallet allows it."],
]);

/** What the agent should know before it plans a payment: active or paused, what it may do, and how much is left. */
export const walletProvider: Provider = {
  name: "KILLSWITCH_SOLANA_WALLET",
  description: "The Killswitch Solana wallet: whether the agent may spend, what it may do, and how much is left this period",
  get: async (runtime: IAgentRuntime, _message: Memory) => {
    if (!configOf(runtime)) return { text: "" };
    const raw = await actionsFor(runtime).status();
    try {
      const s = JSON.parse(raw);
      const state = s.killed ? "killed by its owner" : s.paused ? "PAUSED (do not try to spend)" : s.active ? "active" : "inactive";
      const text = [
        `Killswitch wallet on Solana: ${state}. This agent may ${s.may}.`,
        `Caps: ${s.caps.join("; ")}.`,
        `Balances: ${Object.entries(s.balances).map(([k, v]) => `${v} ${k}`).join(", ")}.`,
        "Payments over a cap are refused on-chain; unusual ones wait for the owner.",
      ].join(" ");
      return { text, values: { killswitchActive: !!s.active }, data: { killswitch: s } };
    } catch {
      return { text: `Killswitch wallet on Solana: ${raw.split("\n")[0]}` };
    }
  },
};

/** The plugin: four wallet actions and the wallet provider. */
export const killswitchSolanaPlugin: Plugin = {
  name: "killswitch-solana",
  description: "A Solana wallet the agent can only spend inside its owner's on-chain limits, with a guardian and a kill switch",
  actions: [walletStatusAction, sendAction, swapAction, payX402Action],
  providers: [walletProvider],
  init: async (_config, runtime) => {
    if (!configOf(runtime)) runtime.logger?.warn?.(`killswitch-solana: not set up yet; add ${SETTINGS.join(", ")} to the character's secrets`);
  },
};

export default killswitchSolanaPlugin;
