// What an AI agent uses to act on a Killswitch wallet on Solana. The agent holds only its session key; it signs each
// payment request, the relay checks it (guardian rules, AI review, owner approval) and submits it paying the fee, and
// the program enforces the owner's caps whatever happens. The agent needs no SOL.
import { Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { opMessage, signOp, swapMessage } from "../../shared/solana.js";

export type SolanaAgentOptions = {
  relayUrl: string;
  /** the protected wallet (base58) */
  wallet: string;
  /** the agent's id on that wallet (32 bytes, hex) */
  agentId: string;
  /** the agent's session key: a base58 Solana secret key (64 bytes) or a JSON byte array */
  sessionKey: string;
};

export type SolanaOpResult = {
  id: string; status: "confirmed" | "blocked" | "held" | "rejected" | "failed" | "denied"; verdict: string; reasons: string[];
  tx?: string; paused?: boolean; remaining?: Record<string, string>;
  /** a swap: what it bought */
  got?: string;
};

const b58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function fromBase58(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const i = b58.indexOf(ch);
    if (i < 0) throw new Error("bad base58");
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const ch of s) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

const toRaw = (amount: string, decimals: number) => {
  const [whole, frac = ""] = amount.trim().split(".");
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
};
function tokenOf(c: { tokens: Record<string, { symbol: string; mint: string; decimals: number }> }, symbol: string) {
  const t = c.tokens[symbol.toUpperCase()] ?? Object.values(c.tokens).find((x) => x.symbol.toUpperCase() === symbol.toUpperCase());
  if (!t) throw new Error(`unknown token ${symbol}; known: ${Object.keys(c.tokens).join(", ")}`);
  return t;
}

export function createKillswitchSolanaAgent(opts: SolanaAgentOptions) {
  const base = opts.relayUrl.replace(/\/$/, "");
  const secret = opts.sessionKey.trim().startsWith("[") ? Uint8Array.from(JSON.parse(opts.sessionKey)) : fromBase58(opts.sessionKey.trim());
  const key = Keypair.fromSecretKey(secret);
  const wallet = new PublicKey(opts.wallet);
  const agentId = Uint8Array.from(Buffer.from(opts.agentId.replace(/^0x/, ""), "hex"));
  type Cfg = { tokens: Record<string, { symbol: string; mint: string; decimals: number }>; dex: { program: string } | null };
  let cfg: Cfg | null = null;

  async function api<T>(path: string, init?: RequestInit): Promise<T> {
    const r = await fetch(base + path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
    const body = await r.json();
    if (!r.ok) throw new Error(`Killswitch: ${body.error ?? r.statusText}`);
    return body as T;
  }
  const config = async (): Promise<Cfg> => (cfg ??= await api<Cfg>("/v1/sol/config"));

  /** This agent's permission: active or paused, caps and what's left. */
  const status = () => api<any>(`/v1/sol/wallets/${wallet.toBase58()}/agents/${Buffer.from(agentId).toString("hex")}`);

  /** The wallet's balances, in whole tokens. */
  async function balances(): Promise<Record<string, string>> {
    const [w, c] = await Promise.all([api<any>(`/v1/sol/wallets/${wallet.toBase58()}`), config()]);
    const out: Record<string, string> = {};
    for (const [sym, raw] of Object.entries(w.balances as Record<string, string>)) {
      const t = Object.values(c.tokens).find((x) => x.symbol === sym);
      out[sym] = (Number(raw) / 10 ** (t?.decimals ?? 0)).toString();
    }
    return out;
  }

  /** Pay `amount` (whole tokens, e.g. "12.5") of `symbol` to a person's Solana address. `intent` is the real reason. */
  async function transfer(symbol: string, to: string, amount: string, intent: string): Promise<SolanaOpResult> {
    const c = await config();
    const t = tokenOf(c, symbol);
    const st = await status();
    if (!st.exists) throw new Error("Killswitch: this agent has no permission on the wallet");
    const mint = new PublicKey(t.mint);
    const person = new PublicKey(to);
    const ata = getAssociatedTokenAddressSync(mint, person, true);
    const raw = toRaw(amount, t.decimals);
    const nonce = BigInt(st.nonce);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
    const msg = opMessage({ wallet, agentId, mint, to: ata, amount: raw, nonce, deadline });
    const signature = Buffer.from(signOp(key.secretKey, msg)).toString("hex");
    return api<SolanaOpResult>("/v1/sol/ops", {
      method: "POST",
      body: JSON.stringify({
        wallet: wallet.toBase58(), agentId: Buffer.from(agentId).toString("hex"), mint: t.mint, to: ata.toBase58(), toOwner: person.toBase58(),
        amount: raw.toString(), nonce: nonce.toString(), deadline: deadline.toString(), signature, intent,
      }),
    });
  }

  /** What `amount` of `sell` would buy now (whole tokens). */
  async function quote(sell: string, buy: string, amount: string) {
    const c = await config();
    const [s, b] = [tokenOf(c, sell), tokenOf(c, buy)];
    const q = await api<{ out: string; text: string }>(`/v1/sol/quote?sell=${s.mint}&buy=${b.mint}&amountIn=${toRaw(amount, s.decimals)}`);
    return { out: (Number(q.out) / 10 ** b.decimals).toString(), outRaw: BigInt(q.out), text: q.text };
  }

  /** Swap `amount` of `sell` for `buy` (whole tokens), accepting at most `maxSlippagePct` less than the price now.
   *  Only if the owner gave this agent swap permission (trading or auto-buy). `intent` is the real reason. */
  async function swap(sell: string, buy: string, amount: string, intent: string, maxSlippagePct = 1): Promise<SolanaOpResult> {
    const c = await config();
    if (!c.dex) throw new Error("Killswitch: swaps aren't available on this network yet");
    const [s, b] = [tokenOf(c, sell), tokenOf(c, buy)];
    const st = await status();
    if (!st.exists) throw new Error("Killswitch: this agent has no permission on the wallet");
    if (!st.swap) throw new Error("Killswitch: this agent may not swap (the owner gave it payments only)");
    const amountIn = toRaw(amount, s.decimals);
    const q = await api<{ out: string }>(`/v1/sol/quote?sell=${s.mint}&buy=${b.mint}&amountIn=${amountIn}`);
    const slip = BigInt(Math.round(Math.min(Math.max(maxSlippagePct, 0), 50) * 100));
    const minOut = (BigInt(q.out) * (10_000n - slip)) / 10_000n;
    const nonce = BigInt(st.nonce);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
    const msg = swapMessage({ wallet, agentId, sell: new PublicKey(s.mint), buy: new PublicKey(b.mint), amountIn, minOut, dex: new PublicKey(c.dex.program), nonce, deadline });
    const signature = Buffer.from(signOp(key.secretKey, msg)).toString("hex");
    return api<SolanaOpResult>("/v1/sol/swaps", {
      method: "POST",
      body: JSON.stringify({
        wallet: wallet.toBase58(), agentId: Buffer.from(agentId).toString("hex"), sell: s.mint, buy: b.mint, amountIn: amountIn.toString(),
        minOut: minOut.toString(), nonce: nonce.toString(), deadline: deadline.toString(), signature, intent,
      }),
    });
  }

  /** Wait for a held payment's decision (the owner approves or denies it in the app). */
  async function waitForDecision(id: string, timeoutMs = 120_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const op = await api<any>(`/v1/sol/ops/${id}`);
      if (op.status !== "held" && op.status !== "pending") return op;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return api<any>(`/v1/sol/ops/${id}`);
  }

  return { address: key.publicKey.toBase58(), status, balances, transfer, quote, swap, waitForDecision };
}

export type KillswitchSolanaAgent = ReturnType<typeof createKillswitchSolanaAgent>;
