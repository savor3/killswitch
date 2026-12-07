// Killswitch for Virtuals GAME: a worker (and its functions) that give a GAME agent a wallet it can only spend
// inside the owner's on-chain limits. The agent holds a scoped agent key; every function goes through the
// Killswitch relay and guardian, and the wallet contract enforces the caps whatever happens.
//
//   const killswitch = killswitchConfigFromEnv();      // KS_RELAY, KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY
//   const agent = new GameAgent(process.env.GAME_API_KEY!, {
//     name: "Research agent", goal: "…", description: "…",
//     workers: [killswitchWorker(killswitch)],
//   });
//   await agent.init();
//   await agent.run(60);
//
// A ChatAgent takes the functions instead: createChat({ ..., actionSpace: killswitchFunctions(killswitch) }).
import { ExecutableGameFunctionResponse, ExecutableGameFunctionStatus, GameFunction, GameWorker } from "@virtuals-protocol/game";
import type { Address, Hex } from "viem";
import { createKillswitchAgent } from "../../sdk/index.js";
import { ACTIONS, walletActions, type ActionSpec } from "../../sdk/actions.js";

/** The agent's settings, as the Killswitch web app shows them when the agent is created. */
export type KillswitchConfig = {
  /** The Killswitch relay, e.g. https://usekillswitch.xyz */
  relayUrl: string;
  /** The protected wallet (the Killswitch account contract). */
  account: Address;
  /** The agent's id on that wallet. */
  agentId: Hex;
  /** The agent's own key. It can only act inside the limits the owner set; keep it private all the same. */
  sessionKey: Hex;
  /** How long a held x402 payment waits for the owner's decision (default 90 s). */
  waitForApprovalMs?: number;
};

/** The settings from the environment: KS_RELAY (default the hosted relay), KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY. */
export function killswitchConfigFromEnv(env: Record<string, string | undefined> = process.env): KillswitchConfig {
  const need = (k: string) => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`Killswitch: ${k} is not set. Create an agent in the Killswitch web app and copy its settings.`);
    return v;
  };
  return {
    relayUrl: env.KS_RELAY?.trim() || "https://usekillswitch.xyz",
    account: need("KS_ACCOUNT") as Address,
    agentId: need("KS_AGENT_ID") as Hex,
    sessionKey: need("KS_SESSION_KEY") as Hex,
  };
}

/**
 * Whether a result is a success for GAME. GAME's planner retries or works around a Failed function, so anything the
 * wallet refused (blocked, rejected, paused, over the price) is Failed and says why; a payment held for the owner is
 * Done, with the instruction not to retry, since it is on its way to the owner and repeating it would only add more.
 */
function outcome(text: string): ExecutableGameFunctionStatus {
  const first = text.split("\n")[0];
  if (/^(error:|invalid )/.test(first)) return ExecutableGameFunctionStatus.Failed;
  if (/^status: (blocked|rejected|failed|denied)/.test(first)) return ExecutableGameFunctionStatus.Failed;
  if (/^status: (confirmed|held)/.test(first) || /^paid /.test(first)) return ExecutableGameFunctionStatus.Done;
  if (/^\{/.test(first)) return ExecutableGameFunctionStatus.Done; // the wallet's status
  if (/^no payment was asked/.test(first)) return ExecutableGameFunctionStatus.Done; // a free page: its content is there
  // x402: not paid. Held for the owner is still on its way; anything else did not happen.
  return /status: held/.test(text) ? ExecutableGameFunctionStatus.Done : ExecutableGameFunctionStatus.Failed;
}

/** The four Killswitch functions for a GAME agent: wallet_status, wallet_send, wallet_swap, wallet_pay_x402. */
export function killswitchFunctions(config: KillswitchConfig): GameFunction<any>[] {
  const agent = createKillswitchAgent({ relayUrl: config.relayUrl, account: config.account, agentId: config.agentId, sessionKey: config.sessionKey });
  const run = walletActions(agent, { waitForApprovalMs: config.waitForApprovalMs });
  const fn = (spec: ActionSpec, invoke: (a: any) => Promise<string>, hint?: string) =>
    new GameFunction({
      name: spec.name,
      description: spec.description,
      args: Object.entries(spec.fields).map(([name, f]) => ({ name, description: f.description, type: "string", ...(f.optional ? { optional: true } : {}) })),
      hint,
      executable: async (args, logger) => {
        const missing = Object.entries(spec.fields).filter(([k, f]) => !f.optional && !String((args as any)[k] ?? "").trim()).map(([k]) => k);
        if (missing.length) return new ExecutableGameFunctionResponse(ExecutableGameFunctionStatus.Failed, `missing: ${missing.join(", ")}`);
        const text = await invoke(args);
        logger(`killswitch ${spec.name}: ${text.split("\n")[0]}`);
        return new ExecutableGameFunctionResponse(outcome(text), text);
      },
    });
  return [
    fn(ACTIONS.status, () => run.status(), "Check this before spending: it shows the caps and what is left."),
    fn(ACTIONS.send, run.send, "Never retry a blocked or rejected payment, and never split it into smaller ones to get around a cap."),
    fn(ACTIONS.swap, run.swap),
    fn(ACTIONS.payX402, run.payX402, "Use when a URL answers 402 Payment Required. Set maxAmount."),
  ];
}

/** What the agent sees of its wallet on every step: its limits, what is left, and the balances. */
async function environment(config: KillswitchConfig) {
  const agent = createKillswitchAgent({ relayUrl: config.relayUrl, account: config.account, agentId: config.agentId, sessionKey: config.sessionKey });
  try {
    const [s, balances, funding] = await Promise.all([agent.status(), agent.balances(), agent.funding()]);
    return {
      killswitch_wallet: config.account,
      agent_state: s.killed ? "stopped" : s.paused ? "paused: do not use the wallet" : s.active ? "active" : "not active",
      allowed: s.rules.map((r: any) => r.name),
      spending_left_this_period: s.limits.map((l: any) => l.text),
      balances,
      ...(funding.length ? { also_available: funding.map((f) => `${f.available} ${f.token} from the owner's ${f.kind === "metamask" ? "MetaMask" : "Base Account"}, pulled when a payment needs it`) } : {}),
      rules: "The wallet owner's limits are enforced on-chain. Payments over a cap are refused; new recipients may be held for the owner.",
    };
  } catch (e) {
    return { killswitch_wallet: config.account, error: `could not read the wallet: ${(e as Error).message}` };
  }
}

/** A GAME worker holding the four Killswitch functions, with the wallet's limits and balances as its environment. */
export function killswitchWorker(config: KillswitchConfig, options: { id?: string; name?: string; description?: string } = {}) {
  return new GameWorker({
    id: options.id ?? "killswitch_wallet",
    name: options.name ?? "Killswitch wallet",
    description:
      options.description ??
      "Handles money for the agent through its Killswitch protected wallet: checks balances and limits, sends tokens, " +
        "swaps on the approved exchange, and pays websites and APIs that charge per request (x402). Every payment is " +
        "checked against the owner's on-chain limits and the guardian; refused payments must not be retried.",
    functions: killswitchFunctions(config) as any,
    getEnvironment: () => environment(config),
  });
}
