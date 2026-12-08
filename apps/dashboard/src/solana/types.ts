// What the Solana app works with: the relay's answers, and everything the pages and dialogs can read or do.
import { PublicKey } from "@solana/web3.js";

export type SolToken = { symbol: string; mint: string; decimals: number; faucet?: boolean };
export type SolCfg = { cluster: string; programId: string; rpc: string; guardian: string; relayer: string; tokens: Record<string, SolToken> };
export type SolLimit = {
  mint: string; symbol: string; decimals: number; maxPerPeriod: string; cosignAbove: string; period: number; remaining: string;
  used: string; resetsAt: number; text: string;
};
export type SolAgent = {
  id: string; address: string; label: string; sessionKey: string; validUntil: number; nonce: string;
  paused: boolean; exists: boolean; killed: boolean; expired: boolean; active: boolean; limits: SolLimit[];
};
export type SolWallet = { address: string; owner: string; guardian: string; epoch: string; vault: string; balances: Record<string, string>; agents: SolAgent[] };
export type SolOp = {
  id: string; wallet: string; agent_id: string; status: string; verdict: string | null; summary: string | null; reasons: string[];
  intent: string | null; recipient: string; recipient_owner: string | null; amount: string; mint: string; tx: string | null;
  source: string; score: number; cosigned: number; error: string | null; created_at: number;
  llm: { verdict: string; confidence: number; reasons: string[] } | null;
  /** the agent's name, added by the app */
  label: string;
};

export type Page = "home" | "agents" | "activity" | "settings";
export type Theme = "system" | "light" | "dark";
export type Created = { label: string; agentId: string; key: string };
export type GrantForm = { label: string; cap: string; cosign: string; days: string };
/** An AI app (claude.ai, ChatGPT) asking to connect through the hosted connector. */
export type ConnectReq = { id: string; client: string; redirectHost: string; expiresAt: number };
export type Sheet =
  | { k: "new" } | { k: "connect"; c: Created } | { k: "kill" } | { k: "approve"; op: SolOp } | { k: "remove"; a: SolAgent }
  | { k: "resume"; a: SolAgent } | { k: "deposit" } | { k: "withdraw" } | { k: "connectApp"; req: ConnectReq };
export type Panel = { k: "op"; id: string } | { k: "agent"; id: string };
export type Pend = { stage: "work"; step: string; hash?: string } | { stage: "failed" | "cancelled"; text: string };

export type SolApp = {
  cfg: SolCfg; usdc: SolToken; owner: PublicKey; info: SolWallet; ops: SolOp[]; held: SolOp[]; busy: string | null; pend: Pend | null;
  wallets: string[]; wallet: string; theme: Theme;
  go: (p: Page) => void; ask: (s: Sheet | null) => void; open: (p: Panel | null) => void;
  decide: (op: SolOp, approve: boolean) => Promise<boolean>;
  agentTx: (name: "pause" | "unpause" | "revoke", a: SolAgent) => Promise<boolean>;
  grant: (f: GrantForm) => Promise<void>; killAll: () => Promise<void>; withdraw: (amount: string) => Promise<boolean>;
  faucet: () => Promise<void>; createWallet: () => Promise<void>; setWallet: (w: string) => void; disconnect: () => void;
  setTheme: (t: Theme) => void; guardianPaused: (a: SolAgent) => boolean;
  grantForApp: (req: ConnectReq, f: GrantForm) => Promise<void>; declineApp: (req: ConnectReq) => Promise<void>;
  signText: (text: string) => Promise<string>;
};

export const SOL_EXPLORER = (kind: "tx" | "address", v: string) => `https://explorer.solana.com/${kind}/${v}?cluster=devnet`;
export const shortSol = (a?: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
/** The identicon reads hex: a Solana address's 32 bytes as hex. */
export const idHex = (a: string) => {
  try {
    return Array.from(new PublicKey(a).toBytes(), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return "0";
  }
};
export const units = (raw: string | bigint, decimals: number) => Number(BigInt(raw)) / 10 ** decimals;
export const toRaw = (v: string, decimals: number) => {
  const [w, f = ""] = v.trim().split(".");
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
};
export const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const opWhat = (o: SolOp, usdc: SolToken) =>
  sentence(o.summary ?? `send ${units(o.amount, usdc.decimals).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${usdc.symbol} to ${shortSol(o.recipient_owner ?? o.recipient)}`);
