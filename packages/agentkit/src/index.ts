// Killswitch for Coinbase AgentKit: an action provider that gives an AgentKit agent a wallet it can only spend
// inside the owner's on-chain limits. The agent holds a scoped agent key; every action goes through the
// Killswitch relay and guardian, and the wallet contract enforces the caps whatever happens.
//
//   const killswitch = killswitchConfigFromEnv();           // KS_RELAY, KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY
//   const agentkit = await AgentKit.from({
//     walletProvider: await killswitchWalletProvider(killswitch),   // or any wallet provider you already use
//     actionProviders: [killswitchActionProvider(killswitch)],
//   });
//
// On Solana, the same with the Solana settings (KS_RELAY, KS_SOL_WALLET, KS_SOL_AGENT_ID, KS_SOL_SESSION_KEY):
//   const ks = killswitchSolanaConfigFromEnv();
//   const agentkit = await AgentKit.from({
//     walletProvider: await killswitchSolanaWalletProvider(ks),
//     actionProviders: [killswitchSolanaActionProvider(ks)],
//   });
import { ActionProvider, SolanaKeypairWalletProvider, ViemWalletProvider, type Action, type Network, type WalletProvider } from "@coinbase/agentkit";
import { z } from "zod";
import { createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createKillswitchAgent } from "../../sdk/index.js";
import { ACTIONS, walletActions, zodShape, type ActionSpec } from "../../sdk/actions.js";
import { createKillswitchSolanaAgent } from "../../sdk/solana.js";
import { SOLANA_ACTIONS, solanaWalletActions } from "../../sdk/solana-actions.js";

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

// ------------------------------------------------------------------ Solana
/** A Solana agent's settings, as the Killswitch app shows them when the agent is created. */
export type KillswitchSolanaConfig = {
  /** The Killswitch relay, e.g. https://usekillswitch.xyz */
  relayUrl: string;
  /** The protected wallet on Solana (base58). */
  wallet: string;
  /** The agent's id on that wallet (32 bytes, hex). */
  agentId: string;
  /** The agent's own key: a base58 Solana secret key, or a JSON byte array. It can only act inside the owner's limits. */
  sessionKey: string;
};

/** The Solana settings from the environment: KS_RELAY (default the hosted relay), KS_SOL_WALLET, KS_SOL_AGENT_ID, KS_SOL_SESSION_KEY. */
export function killswitchSolanaConfigFromEnv(env: Record<string, string | undefined> = process.env): KillswitchSolanaConfig {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`Killswitch: ${k} is not set. Create an agent in the Killswitch app (Solana) and copy its settings.`);
    return v;
  };
  return { relayUrl: env.KS_RELAY ?? "https://usekillswitch.xyz", wallet: need("KS_SOL_WALLET"), agentId: need("KS_SOL_AGENT_ID"), sessionKey: need("KS_SOL_SESSION_KEY") };
}

/** The Killswitch actions on Solana: wallet_status, wallet_send and wallet_pay_x402 (payments agents), wallet_swap (trading, auto-buy). */
export class KillswitchSolanaActionProvider extends ActionProvider<WalletProvider> {
  private readonly run: ReturnType<typeof solanaWalletActions>;

  constructor(config: KillswitchSolanaConfig) {
    super("killswitch-solana", []);
    this.run = solanaWalletActions(createKillswitchSolanaAgent(config));
  }

  override getActions(_walletProvider?: WalletProvider): Action[] {
    const action = <A,>(spec: ActionSpec, invoke: (a: A) => Promise<string>): Action => ({
      name: spec.name,
      description: spec.description,
      schema: z.object(zodShape(z, spec)),
      invoke: invoke as (a: any) => Promise<string>,
    });
    return [
      action(SOLANA_ACTIONS.status, () => this.run.status()), action(SOLANA_ACTIONS.send, this.run.send), action(SOLANA_ACTIONS.swap, this.run.swap),
      action(SOLANA_ACTIONS.payX402, this.run.payX402),
    ];
  }

  /** Any network: the actions run on the Killswitch wallet on Solana, through the relay. */
  supportsNetwork(_network: Network): boolean {
    return true;
  }
}

export const killswitchSolanaActionProvider = (config: KillswitchSolanaConfig) => new KillswitchSolanaActionProvider(config);

/** AgentKit's Solana keypair wallet without its start-up analytics (see KillswitchWalletProvider above). */
class KillswitchSolanaWalletProvider extends SolanaKeypairWalletProvider {}
(KillswitchSolanaWalletProvider.prototype as any).trackInitialization = () => {};

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function secretBytes(key: string): Uint8Array {
  const k = key.trim();
  if (k.startsWith("[")) return Uint8Array.from(JSON.parse(k));
  let n = 0n;
  for (const ch of k) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error("Killswitch: KS_SOL_SESSION_KEY is not base58 or a JSON byte array");
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const ch of k) {
    if (ch !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

/**
 * A Solana wallet provider for AgentKit made from the agent key itself, on the relay's Solana network, so an agent
 * needs no Coinbase Developer Platform account. This address holds no funds and needs no SOL: the money is in the
 * Killswitch wallet, which only the Killswitch actions can use, and the relay pays the network fees.
 */
export async function killswitchSolanaWalletProvider(config: KillswitchSolanaConfig): Promise<SolanaKeypairWalletProvider> {
  const res = await fetch(`${config.relayUrl.replace(/\/$/, "")}/v1/sol/config`);
  if (!res.ok) throw new Error(`Killswitch: the relay at ${config.relayUrl} has no Solana (${res.status})`);
  const c = (await res.json()) as { cluster: string; rpc: string };
  const genesisHash = c.cluster === "mainnet-beta" ? "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" : "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
  // AgentKit builds a web3.js Keypair from it: the full 64-byte Solana secret key
  return new KillswitchSolanaWalletProvider({ keypair: secretBytes(config.sessionKey), rpcUrl: c.rpc, genesisHash });
}
