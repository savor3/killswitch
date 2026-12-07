// Types for killswitch-game (the build copies this file to dist/index.d.ts).
import { GameFunction, GameWorker } from "@virtuals-protocol/game";

/** The agent's settings, as the Killswitch web app shows them when the agent is created. */
export type KillswitchConfig = {
  /** The Killswitch relay, e.g. https://usekillswitch.xyz */
  relayUrl: string;
  /** The protected wallet (the Killswitch account contract). */
  account: `0x${string}`;
  /** The agent's id on that wallet. */
  agentId: `0x${string}`;
  /** The agent's own key. It can only act inside the limits the owner set; keep it private all the same. */
  sessionKey: `0x${string}`;
  /** How long a held x402 payment waits for the owner's decision (default 90 s). */
  waitForApprovalMs?: number;
};

/** The settings from the environment: KS_RELAY (default the hosted relay), KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY. */
export declare function killswitchConfigFromEnv(env?: Record<string, string | undefined>): KillswitchConfig;

/** The four Killswitch functions: wallet_status, wallet_send, wallet_swap, wallet_pay_x402 (e.g. a ChatAgent's actionSpace). */
export declare function killswitchFunctions(config: KillswitchConfig): GameFunction<any>[];

/** A GAME worker with the four functions, and the wallet's limits and balances as its environment. */
export declare function killswitchWorker(
  config: KillswitchConfig,
  options?: { id?: string; name?: string; description?: string },
): GameWorker;
