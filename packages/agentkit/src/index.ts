// Killswitch for Coinbase AgentKit: an action provider that gives an AgentKit agent a wallet it can only spend
// inside the owner's on-chain limits. The agent holds a scoped agent key; every action goes through the
// Killswitch relay and guardian, and the wallet contract enforces the caps whatever happens.
//
//   const killswitch = killswitchConfigFromEnv();           // KS_RELAY, KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY
//   const agentkit = await AgentKit.from({
//     walletProvider: await killswitchWalletProvider(killswitch),   // or any wallet provider you already use
//     actionProviders: [killswitchActionProvider(killswitch)],
//   });
import { ActionProvider, ViemWalletProvider, type Action, type Network, type WalletProvider } from "@coinbase/agentkit";
import { z } from "zod";
import { createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createKillswitchAgent } from "../../sdk/index.js";
import { ACTIONS, walletActions, zodShape, type ActionSpec } from "../../sdk/actions.js";

/** The agent's settings, as the Killswitch dashboard shows them when the agent is created. */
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
    const v = env[k];
    if (!v) throw new Error(`Killswitch: ${k} is not set. Create an agent in the Killswitch dashboard and copy its settings.`);
    return v;
  };
  return {
    relayUrl: env.KS_RELAY ?? "https://usekillswitch.xyz",
    account: need("KS_ACCOUNT") as Address,
    agentId: need("KS_AGENT_ID") as Hex,
    sessionKey: need("KS_SESSION_KEY") as Hex,
  };
}

export class KillswitchActionProvider extends ActionProvider<WalletProvider> {
  private readonly run: ReturnType<typeof walletActions>;

  constructor(config: KillswitchConfig) {
    super("killswitch", []);
    const agent = createKillswitchAgent({ relayUrl: config.relayUrl, account: config.account, agentId: config.agentId, sessionKey: config.sessionKey });
    this.run = walletActions(agent, { waitForApprovalMs: config.waitForApprovalMs });
  }

  /** The four Killswitch actions. They don't use AgentKit's wallet: the Killswitch wallet acts through the relay. */
  override getActions(_walletProvider?: WalletProvider): Action[] {
    const action = <A,>(spec: ActionSpec, invoke: (a: A) => Promise<string>): Action => ({
      name: spec.name,
      description: spec.description,
      schema: z.object(zodShape(z, spec)),
      invoke: invoke as (a: any) => Promise<string>,
    });
    return [
      action(ACTIONS.status, () => this.run.status()),
      action(ACTIONS.send, this.run.send),
      action(ACTIONS.swap, this.run.swap),
      action(ACTIONS.payX402, this.run.payX402),
    ];
  }

  /** Any network: the actions run on the Killswitch wallet's own chain, whatever AgentKit's wallet is on. */
  supportsNetwork(_network: Network): boolean {
    return true;
  }
}

export const killswitchActionProvider = (config: KillswitchConfig) => new KillswitchActionProvider(config);

/**
 * A viem wallet provider without AgentKit's start-up analytics. AgentKit's WalletProvider sends an
 * "agent_initialization" event (with the wallet's address and chain) to Coinbase one tick after it is made, and
 * does not await it: when that endpoint answers with an error, the rejection is unhandled and Node stops the
 * agent. Killswitch agents send nothing; the method is replaced on this class's prototype (it is private in
 * AgentKit's types).
 */
class KillswitchWalletProvider extends ViemWalletProvider {}
(KillswitchWalletProvider.prototype as any).trackInitialization = () => {};

/**
 * A wallet provider for AgentKit made from the agent key itself, on the Killswitch wallet's chain, so an agent
 * needs no Coinbase Developer Platform account. This address holds no funds: the money is in the Killswitch
 * wallet, which only the Killswitch actions can spend. Use your own wallet provider instead if you have one.
 */
export async function killswitchWalletProvider(config: KillswitchConfig): Promise<ViemWalletProvider> {
  const res = await fetch(`${config.relayUrl.replace(/\/$/, "")}/v1/config`);
  if (!res.ok) throw new Error(`Killswitch: the relay at ${config.relayUrl} did not answer (${res.status})`);
  const c = (await res.json()) as { chainId: number; rpc: string };
  const chain = {
    id: c.chainId,
    name: `chain-${c.chainId}`,
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [c.rpc] } },
  } as const;
  const client = createWalletClient({ account: privateKeyToAccount(config.sessionKey), chain, transport: http(c.rpc) });
  return new KillswitchWalletProvider(client as any);
}
