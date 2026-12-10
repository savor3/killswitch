// What an AI agent uses to act on a Killswitch wallet on Solana. The agent holds only its session key; it signs each
// payment request, the relay checks it (guardian rules, AI review, owner approval) and submits it paying the fee, and
// the program enforces the owner's caps whatever happens. The agent needs no SOL.
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { opMessage, signOp, swapMessage, vaultPda } from "../../shared/solana.js";
import { readX402Ask, readX402Receipt, x402Headers } from "../../shared/x402.js";

/** x402's names for the Solana clusters: v1's and v2's (CAIP-2, the genesis hash). */
const X402_SOLANA: Record<string, string[]> = {
  devnet: ["solana-devnet", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
  "mainnet-beta": ["solana", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"],
};

export type SolanaX402Options = {
  method?: string; headers?: Record<string, string>; body?: string;
  /** the most this one request may cost, in whole tokens (e.g. "0.10"): a higher price is refused before paying */
  maxAmount?: string;
  /** why the agent buys this, for the guardian and the activity list */
  reason?: string;
  /** how long a held payment waits for the owner's decision (default: don't wait) */
  waitForApprovalMs?: number;
  /** how the site is fetched (a hosted server passes one that refuses internal addresses) */
  fetch?: typeof fetch;
};
export type SolanaX402Result = {
  paid: boolean; status: number; body: string; price?: string; payTo?: string; op?: SolanaOpResult;
  settlement?: { success: boolean; transaction?: string; network?: string; payer?: string }; note?: string;
  /** an uncollected payment returned to the wallet */
  refunded?: string;
};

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
  type Cfg = { cluster: string; relayer: string; tokens: Record<string, { symbol: string; mint: string; decimals: number }>; dex: { program: string } | null };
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

  /** More the wallet can top itself up with from the owner's own wallet (Phantom…), right now, per token (whole units). */
  async function funding(): Promise<{ symbol: string; available: string }[]> {
    const w = await api<any>(`/v1/sol/wallets/${wallet.toBase58()}`);
    return (w.funding ?? []).filter((f: any) => BigInt(f.available) > 0n).map((f: any) => ({ symbol: f.symbol, available: (Number(f.available) / 10 ** f.decimals).toString() }));
  }

  /** Pay `amount` (whole tokens, e.g. "12.5") of `symbol` to a person's Solana address. `intent` is the real reason. */
  async function transfer(symbol: string, to: string, amount: string, intent: string): Promise<SolanaOpResult> {
    const t = tokenOf(await config(), symbol);
    return pay(t.mint, new PublicKey(to), toRaw(amount, t.decimals), intent);
  }

  /** One signed payment out of the vault to `person`'s token account (x402: to the agent's own, naming the seller). */
  async function pay(mintStr: string, person: PublicKey, raw: bigint, intent: string, x402?: { url: string; payTo: string }): Promise<SolanaOpResult> {
    const st = await status();
    if (!st.exists) throw new Error("Killswitch: this agent has no permission on the wallet");
    const mint = new PublicKey(mintStr);
    const ata = getAssociatedTokenAddressSync(mint, person, true);
    const nonce = BigInt(st.nonce);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
    const msg = opMessage({ wallet, agentId, mint, to: ata, amount: raw, nonce, deadline });
    const signature = Buffer.from(signOp(key.secretKey, msg)).toString("hex");
    return api<SolanaOpResult>("/v1/sol/ops", {
      method: "POST",
      body: JSON.stringify({
        wallet: wallet.toBase58(), agentId: Buffer.from(agentId).toString("hex"), mint: mintStr, to: ata.toBase58(), toOwner: person.toBase58(),
        amount: raw.toString(), nonce: nonce.toString(), deadline: deadline.toString(), signature, intent, x402,
      }),
    });
  }

  /** What is in this agent's own account for a token (an x402 payment waiting to be collected, normally nothing). */
  const x402Account = (mint: string) =>
    api<{ account: string; balance: string }>(`/v1/sol/x402/account?wallet=${wallet.toBase58()}&agentId=${Buffer.from(agentId).toString("hex")}&mint=${mint}`);

  /** Return an uncollected x402 payment to the wallet's vault (the agent signs; the relay pays the fee). */
  async function sweepX402(mintStr: string): Promise<string | null> {
    const c = await config();
    const { balance } = await x402Account(mintStr);
    if (BigInt(balance) === 0n) return null;
    const t = Object.values(c.tokens).find((x) => x.mint === mintStr)!;
    const mint = new PublicKey(mintStr);
    const vault = vaultPda(wallet);
    const { blockhash } = await api<{ blockhash: string }>("/v1/sol/blockhash");
    const tx = new Transaction({ feePayer: new PublicKey(c.relayer), recentBlockhash: blockhash }).add(
      createTransferCheckedInstruction(getAssociatedTokenAddressSync(mint, key.publicKey, true), mint, getAssociatedTokenAddressSync(mint, vault, true), key.publicKey, BigInt(balance), t.decimals),
    );
    tx.partialSign(key);
    await api("/v1/sol/x402/sweep", {
      method: "POST",
      body: JSON.stringify({ wallet: wallet.toBase58(), agentId: Buffer.from(agentId).toString("hex"), tx: tx.serialize({ requireAllSignatures: false }).toString("base64") }),
    });
    return `${Number(balance) / 10 ** t.decimals} ${t.symbol}`;
  }

  /**
   * Fetch a URL that may cost money (x402). If the site answers 402, the price it asks is paid through Killswitch like
   * any payment (caps, guardian, owner approval when held): exactly that amount moves from the vault to the agent's own
   * account, the agent signs the x402 transfer from there, and the request is sent again with it. The site, not the
   * agent, says where the money goes; Killswitch decides whether it may. A payment the site doesn't collect goes back.
   */
  async function payX402(url: string, o: SolanaX402Options = {}): Promise<SolanaX402Result> {
    const c = await config();
    const init: RequestInit = { method: o.method ?? "GET", headers: o.headers, body: o.body };
    const get = o.fetch ?? fetch;
    const first = await get(url, init);
    if (first.status !== 402) {
      const note = first.ok ? "no payment was asked" : `the site answered HTTP ${first.status} without asking for payment; nothing was paid`;
      return { paid: false, status: first.status, body: await first.text(), note };
    }
    const ask = await readX402Ask(first);
    const networks = X402_SOLANA[c.cluster] ?? [];
    const tokens = Object.values(c.tokens);
    // the "exact" scheme, on this cluster, in a token the wallet holds, with a fee payer named by the site's facilitator
    const req = (ask?.offers ?? []).find((r) => r.scheme === "exact" && networks.includes(r.network) && tokens.some((t) => t.mint === r.asset) && typeof r.extra?.feePayer === "string");
    if (!ask || !req) {
      const offered = (ask?.offers ?? []).map((r) => `${r.scheme} on ${r.network}`).join(", ") || "nothing readable";
      return { paid: false, status: 402, body: "", note: `this site asks for a payment this wallet can't make (it offers: ${offered}; this wallet pays on ${networks.join(" / ") || c.cluster})` };
    }
    const t = tokens.find((x) => x.mint === req.asset)!;
    const value = BigInt(req.amount);
    const price = `${Number(value) / 10 ** t.decimals} ${t.symbol}`;
    if (o.maxAmount !== undefined && value > toRaw(o.maxAmount, t.decimals)) {
      return { paid: false, status: 402, body: "", price, note: `the site asks ${price}, more than the ${o.maxAmount} ${t.symbol} you allowed for this request` };
    }
    const payTo = new PublicKey(req.payTo);
    const feePayer = new PublicKey(String(req.extra!.feePayer));
    if (feePayer.equals(key.publicKey)) return { paid: false, status: 402, body: "", price, note: "the site named this agent as the fee payer; refused" };

    // 1. an earlier payment the seller never collected goes back first (the relay funds only an empty account)
    await sweepX402(t.mint).catch(() => null);
    // 2. exactly the price, out of the vault through the program (caps, guardian, owner approval when held)
    const intent = `x402: pay ${price} for ${req.resource || url}${req.description ? ` (${req.description})` : ""}${o.reason ? `. ${o.reason}` : ""}`;
    let op = await pay(t.mint, key.publicKey, value, intent, { url: req.resource || url, payTo: payTo.toBase58() });
    if (op.status === "held" && o.waitForApprovalMs) {
      const after = await waitForDecision(op.id, o.waitForApprovalMs);
      op = { ...op, status: after.status, tx: after.tx ?? op.tx, reasons: after.reasons ?? op.reasons };
    }
    if (op.status !== "confirmed") return { paid: false, status: 402, body: "", price, op, note: `Killswitch did not approve the payment (${op.status})` };

    // 3. the x402 transfer itself, from the agent's account to the seller, the site's facilitator paying the fee
    // a version-0 transaction (what sites advertise in extra.transactionVersions), partially signed by the agent
    const { blockhash } = await api<{ blockhash: string }>("/v1/sol/blockhash");
    const mint = new PublicKey(t.mint);
    const message = new TransactionMessage({
      payerKey: feePayer,
      recentBlockhash: blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 20_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
        createTransferCheckedInstruction(getAssociatedTokenAddressSync(mint, key.publicKey, true), mint, getAssociatedTokenAddressSync(mint, payTo, true), key.publicKey, value, t.decimals),
      ],
    }).compileToV0Message();
    const vtx = new VersionedTransaction(message);
    vtx.sign([key]);
    const transaction = Buffer.from(vtx.serialize()).toString("base64");
    const paidRes = await get(url, { ...init, headers: { ...(o.headers ?? {}), ...x402Headers(ask, req, { transaction }) } });
    const settlement = readX402Receipt(paidRes);
    const result: SolanaX402Result = { paid: paidRes.ok, status: paidRes.status, body: await paidRes.text(), price, payTo: req.payTo, op, settlement };
    if (!paidRes.ok || settlement?.success === false) {
      // not collected: the money goes back to the wallet
      const back = await sweepX402(t.mint).catch(() => null);
      if (back) result.refunded = back;
      result.paid = false;
      result.note = `the site refused the payment after Killswitch approved it${back ? `; ${back} went back to the wallet` : ""}`;
    }
    return result;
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

  return { address: key.publicKey.toBase58(), status, balances, funding, transfer, quote, swap, payX402, sweepX402, waitForDecision };
}

export type KillswitchSolanaAgent = ReturnType<typeof createKillswitchSolanaAgent>;
