// Types for killswitch-eliza-solana (the build copies this file to dist/index.d.ts).
import type { Action, Plugin, Provider } from "@elizaos/core";

/** The agent's settings, as the Killswitch Solana app shows them when the agent is created. */
export type KillswitchSolanaConfig = {
  relayUrl: string;
  /** the protected wallet (base58) */
  wallet: string;
  /** the agent's id (hex) */
  agentId: string;
  /** the agent's session key (base58 secret key or JSON byte array) */
  sessionKey: string;
};

/** Check the wallet: active or paused, what the agent may do, its caps and what is left, and the balances. */
export declare const walletStatusAction: Action;
/** Send tokens to a Solana address, within the caps (parameters: token, to, amount, reason). Payments agents only. */
export declare const sendAction: Action;
/** Swap inside the wallet at the current price (parameters: sell, buy, amount, reason; maxSlippagePct optional). Trading and auto-buy agents only. */
export declare const swapAction: Action;
/** Fetch a paid API that answers HTTP 402 (x402), paying on Solana only what the caps and the guardian allow (parameters: url, reason; method, body, maxAmount optional). Payments agents only. */
export declare const payX402Action: Action;
/** The wallet's state for the agent's context: active or paused, what it may do, caps and balances. */
export declare const walletProvider: Provider;
/** The plugin: the three actions and the provider. Settings: KS_SOL_WALLET, KS_SOL_AGENT_ID, KS_SOL_SESSION_KEY (and KS_RELAY). */
export declare const killswitchSolanaPlugin: Plugin;
export default killswitchSolanaPlugin;
