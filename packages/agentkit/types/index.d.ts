// Types for killswitch-agentkit (the build copies this file to dist/index.d.ts).
import { ActionProvider, ViemWalletProvider, type Action, type Network, type WalletProvider } from "@coinbase/agentkit";

/** The agent's settings, as the Killswitch dashboard shows them when the agent is created. */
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

/** The four Killswitch actions: wallet_status, wallet_send, wallet_swap, wallet_pay_x402. */
export declare class KillswitchActionProvider extends ActionProvider<WalletProvider> {
  constructor(config: KillswitchConfig);
  getActions(walletProvider?: WalletProvider): Action[];
  supportsNetwork(network: Network): boolean;
}

export declare const killswitchActionProvider: (config: KillswitchConfig) => KillswitchActionProvider;

/**
 * A wallet provider for AgentKit made from the agent key itself, on the Killswitch wallet's chain, so an agent needs no
 * Coinbase Developer Platform account. It holds no funds and sends no start-up analytics.
 */
export declare function killswitchWalletProvider(config: KillswitchConfig): Promise<ViemWalletProvider>;
