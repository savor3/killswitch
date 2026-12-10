// What the Solana app works with: the relay's answers, and everything the pages and dialogs can read or do.
import { PublicKey } from "@solana/web3.js";

export type SolToken = { symbol: string; mint: string; decimals: number; faucet?: boolean; name?: string };
export type SolCfg = {
  cluster: string; programId: string; rpc: string; guardian: string; relayer: string; tokens: Record<string, SolToken>;
  dex: { program: string; kind: string } | null;
  /** $KILL staking and guardian bonds (null: not on this network) */
  staking?: { programId: string; mint: string; decimals: number } | null;
};
export type SolLimit = {
  mint: string; symbol: string; decimals: number; maxPerPeriod: string; cosignAbove: string; period: number; remaining: string;
  used: string; resetsAt: number; text: string;
};
export type SolAgent = {
  id: string; address: string; label: string; sessionKey: string; validUntil: number; nonce: string;
  kind: AgentKind; swap: { dex: string; buy: string[] } | null;
  paused: boolean; exists: boolean; killed: boolean; expired: boolean; active: boolean; limits: SolLimit[];
};
export type SolFunding = {
  symbol: string; mint: string; decimals: number; source: string; sourceOwner: string | null; maxPerPeriod: string; period: number; usedThisPeriod: string; resetsAt: number;
  approved: string; sourceBalance: string; available: string;
};
export type SolWallet = { address: string; owner: string; guardian: string; epoch: string; vault: string; balances: Record<string, string>; agents: SolAgent[]; funding?: SolFunding[] };
export type SolOp = {
  id: string; wallet: string; agent_id: string; status: string; verdict: string | null; summary: string | null; reasons: string[];
  intent: string | null; recipient: string; recipient_owner: string | null; amount: string; mint: string; tx: string | null;
  source: string; score: number; cosigned: number; error: string | null; created_at: number;
  kind?: string; out_mint?: string | null; min_out?: string | null; quote_out?: string | null; got?: string | null;
  llm: { verdict: string; confidence: number; reasons: string[] } | null;
  /** the agent's name, added by the app */
  label: string;
};

export type Page = "home" | "agents" | "activity" | "staking" | "settings";
export type Theme = "system" | "light" | "dark";
export type Created = { label: string; agentId: string; key: string; kind?: AgentKind };
export type AgentKind = "payments" | "trader" | "autobuy" | "api";
export type GrantForm = { kind: AgentKind; label: string; cap: string; cosign: string; days: string; solCap: string };
/** The kinds of agent, as on Base: what each may do. */
export const KINDS: { id: AgentKind; title: string; label: string; icon: string; blurb: string; cap: string; cosign: string; caps: string[]; can: string[]; cant: string[]; swaps: boolean }[] = [
  { id: "trader", title: "Trading", label: "Trading bot", icon: "swap", blurb: "Swap between USDC and SOL on the approved exchange.", cap: "100", cosign: "50", caps: ["50", "100", "500", "1000"], can: ["Swap USDC ↔ SOL on the approved exchange"], cant: ["Send funds to any address", "Use any other exchange"], swaps: true },
  { id: "autobuy", title: "Auto-buy", label: "Auto-buy SOL", icon: "cart", blurb: "Buy SOL with USDC, for example on a schedule. It can never sell or withdraw.", cap: "20", cosign: "20", caps: ["10", "20", "50", "100"], can: ["Buy SOL with USDC on the approved exchange"], cant: ["Sell SOL", "Send funds to any address"], swaps: true },
  { id: "payments", title: "Payments", label: "Payments bot", icon: "send", blurb: "Pay invoices, vendors and people in USDC.", cap: "50", cosign: "20", caps: ["25", "50", "100", "500"], can: ["Send USDC (new recipients are checked by the guardian)"], cant: ["Trade or swap", "Touch SOL"], swaps: false },
  { id: "api", title: "Pay-per-use", label: "Research agent", icon: "zap", blurb: "Small payments for APIs, data and tools, on a tight daily budget.", cap: "5", cosign: "2", caps: ["1", "5", "10"], can: ["Pay x402 APIs and data sites per request", "Send small USDC payments"], cant: ["Trade or swap", "Spend more than the budget"], swaps: false },
];
export const kindOf = (id: AgentKind | string) => KINDS.find((k) => k.id === id) ?? KINDS[2];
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
  grant: (f: GrantForm) => Promise<void>; killAll: () => Promise<void>; withdraw: (symbol: string, amount: string) => Promise<boolean>;
  /** USD per whole token (USDC 1; SOL from the exchange's price) */
  prices: Record<string, number>; sol: SolToken | null;
  faucet: () => Promise<void>; createWallet: () => Promise<void>; setWallet: (w: string) => void; disconnect: () => void;
  setTheme: (t: Theme) => void; guardianPaused: (a: SolAgent) => boolean;
  grantForApp: (req: ConnectReq, f: GrantForm) => Promise<void>; declineApp: (req: ConnectReq) => Promise<void>;
  signText: (text: string) => Promise<string>;
  /** Fund from the owner's own wallet (Phantom, Solflare): a daily limit and the wallet's approval (total); or remove it. */
  setFunding: (symbol: string, daily: string, total: string, from?: "login" | "solflare") => Promise<boolean>;
  removeFunding: (symbol: string) => Promise<boolean>;
  /** Build instructions, sign in the owner's wallet, send through the relay (the owner pays the fee). */
  run: (label: string, ixs: () => Promise<import("@solana/web3.js").TransactionInstruction[]>, done: string, title?: string) => Promise<boolean>;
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
