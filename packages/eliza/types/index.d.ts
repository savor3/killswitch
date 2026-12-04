// Types for killswitch-eliza (the build copies this file to dist/index.d.ts).
import type { Action, Plugin, Provider } from "@elizaos/core";

/** The agent's settings, as the Killswitch dashboard shows them when the agent is created. */
export type KillswitchConfig = {
  relayUrl: string;
  account: `0x${string}`;
  agentId: `0x${string}`;
  sessionKey: `0x${string}`;
};

/** Check the wallet: active or paused, what the agent may do, its caps and what is left, and the balances. */
export declare const walletStatusAction: Action;
/** Send tokens, within the caps (parameters: token, to, amount, reason). */
export declare const sendAction: Action;
/** Swap on the approved exchange (parameters: from, to, amount, reason). */
export declare const swapAction: Action;
/** Fetch a paid API that answers HTTP 402, paying only what the caps and the guardian allow (parameters: url, reason; method, body, maxAmount optional). */
export declare const payX402Action: Action;
/** The wallet's state for the agent's context: active or paused, allowed actions, caps and balances. */
export declare const walletProvider: Provider;
/** The plugin: the four actions and the provider. Settings: KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY (and KS_RELAY). */
export declare const killswitchPlugin: Plugin;
export default killswitchPlugin;
