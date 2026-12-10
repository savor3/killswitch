// The guardian for Solana agent payments, the same way as on Base: check the agent's signature, simulate against the
// program, score with the rules, ask the AI review in the grey zone, then pay (co-signing above the agent's line), hold
// for the owner, or reject and pause the agent on-chain. The program enforces the hard limits whatever happens here.
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { opMessage, swapMessage } from "../../../shared/solana.js";
import { review, llmEnabled, type LlmReview } from "../llm.js";
import { ClientError } from "../guardian.js";
import * as sol from "./chain.js";
import * as store from "./store.js";

const BLOCKLIST: Set<string> = new Set(
  existsSync("data/solana-blocklist.json") ? (JSON.parse(readFileSync("data/solana-blocklist.json", "utf8")) as string[]) : [],
);

export type SolSubmitInput = {
  wallet: string; agentId: string; mint: string; to: string; amount: string; nonce: string | number; deadline: string | number;
  signature: string; intent?: string | null;
  /** optional: the person `to` belongs to, when `to` is their associated token account that may not exist yet */
  toOwner?: string;
  /**
   * An x402 payment (fund, then pay): the wallet can't sign an x402 transfer itself (its vault belongs to the program),
   * so exactly the price moves to the agent's own token account (`to`), and the agent pays the seller from there. The
   * guardian judges the seller (`payTo`), not the agent's account; the agent's account must be empty first.
   */
  x402?: { url: string; payTo: string };
};
export type SolResult = {
  id: string; status: string; verdict: string; reasons: string[]; tx?: string; paused?: boolean; llm?: LlmReview | null; remaining?: Record<string, string>;
  /** a swap: what it bought */
  got?: string;
};
type Signal = { points: number; text: string };

/** A signature as hex (128 chars) or base58 (what Solana wallets and tools usually give). */
function sigBytes(s: string): Uint8Array {
  if (/^(0x)?[0-9a-fA-F]{128}$/.test(s)) return Uint8Array.from(Buffer.from(s.replace(/^0x/, ""), "hex"));
  try {
    const b = sol.bs58.decode(s);
    if (b.length === 64) return Uint8Array.from(b);
  } catch {}
  throw new ClientError("signature must be 64 bytes, hex or base58");
}
const agentIdBytes = (s: string) => {
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(s)) throw new ClientError("agentId must be 32 bytes in hex");
  return Uint8Array.from(Buffer.from(s.replace(/^0x/, ""), "hex"));
};
const need = (v: string, what: string) => {
  const p = sol.pk(v);
  if (!p) throw new ClientError(`${what} is not a Solana address`);
  return p;
};

function templateText(a: sol.SolAgent) {
  const caps = a.limits.map((l) => `${sol.fmt(l.mint, l.maxPerPeriod)} per ${Math.round(l.period / 3600)}h (guardian co-signs above ${sol.fmt(l.mint, l.cosignAbove)})`);
  return `"${a.label}": may pay ${a.limits.map((l) => sol.tokenByMint(l.mint)?.symbol ?? sol.short(l.mint)).join(", ")}; caps ${caps.join(", ")}`;
}

async function remainingOf(wallet: PublicKey, agentId: Uint8Array) {
  const a = await sol.readAgent(wallet, agentId);
  const out: Record<string, string> = {};
  for (const l of a?.limits ?? []) out[sol.tokenByMint(l.mint)?.symbol ?? sol.short(l.mint)] = sol.fmt(l.mint, sol.remaining(l));
  return out;
}

async function scoreOp(p: { wallet: sol.SolWallet; agent: sol.SolAgent; agentHex: string; mint: PublicKey; amount: bigint; recipientOwner: PublicKey | null; recipient: PublicKey; intent: string | null; bypass?: boolean }): Promise<Signal[]> {
  const s: Signal[] = [];
  const who = (p.recipientOwner ?? p.recipient).toBase58();
  if (p.bypass) s.push({ points: 40, text: "submitted directly on-chain, bypassing the Killswitch relay" });
  if (BLOCKLIST.has(who) || BLOCKLIST.has(p.recipient.toBase58())) s.push({ points: 100, text: `recipient ${sol.short(who)} is on the scam/drainer blocklist` });
  else if (who !== p.wallet.owner.toBase58() && !store.isKnownRecipient(p.wallet.address.toBase58(), who)) {
    s.push({ points: 30, text: `first payment to new address ${sol.short(who)}` });
  }
  const l = p.agent.limits.find((x) => x.mint.equals(p.mint));
  if (l) {
    const left = sol.remaining(l);
    if (left > 0n && p.amount * 100n >= left * 80n) s.push({ points: 25, text: `uses ${Number((p.amount * 100n) / left)}% of the remaining ${sol.fmt(p.mint, left)} cap` });
  }
  const recent = store.recentOps(p.wallet.address.toBase58(), p.agentHex, 600);
  if (recent.length >= 5) s.push({ points: 20, text: `${recent.length} operations in the last 10 minutes` });
  if (!p.intent && !p.bypass) s.push({ points: 10, text: "no stated intent" });
  return s;
}
const total = (s: Signal[]) => s.reduce((a, x) => a + x.points, 0);

/** An agent's payment request: checked, scored, then paid, held for the owner, or refused (and the agent paused). */
export async function submit(input: SolSubmitInput): Promise<SolResult> {
  const walletKey = need(input.wallet, "wallet");
  const mint = need(input.mint, "mint");
  const to = need(input.to, "to");
  const agentId = agentIdBytes(input.agentId);
  const agentHex = Buffer.from(agentId).toString("hex");
  const signature = sigBytes(input.signature);
  let amount: bigint, nonce: bigint, deadline: bigint;
  try {
    [amount, nonce, deadline] = [BigInt(input.amount), BigInt(input.nonce), BigInt(input.deadline)];
  } catch {
    throw new ClientError("amount, nonce and deadline must be whole numbers");
  }
  if (amount <= 0n) throw new ClientError("amount must be more than zero");
  const intent = input.intent?.slice(0, 500) ?? null;

  const wallet = await sol.readWallet(walletKey);
  if (!wallet) throw new ClientError("not a Killswitch wallet on Solana");
  const agent = await sol.readAgent(walletKey, agentId);
  if (!agent || !agent.exists) throw new ClientError("agent has no permission on this wallet");
  // the agent's own signature over exactly this payment, checked before anything is spent on it
  const msg = opMessage({ wallet: walletKey, agentId, mint, to, amount, nonce, deadline });
  if (!ed25519.verify(signature, msg, agent.sessionKey.toBytes())) throw new ClientError("bad signature: not this agent's key, or not this payment");
  if (nonce !== agent.nonce) throw new ClientError(`stale or reused request (nonce ${nonce}, expected ${agent.nonce})`);
  // a trading / auto-buy agent may only swap (the program refuses it too)
  if ((await sol.readSwapRules(walletKey, agentId))?.buyMints.length) throw new ClientError("this agent may only swap (trading or auto-buy), not send payments");

  const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
  // x402: the money goes to the agent's own token account for this mint, and only when it is empty (one payment at a
  // time); the seller is who the guardian judges and who the activity shows
  let seller: PublicKey | null = null;
  if (input.x402) {
    seller = need(input.x402.payTo, "x402.payTo");
    if (!/^https?:\/\//.test(String(input.x402.url ?? ""))) throw new ClientError("x402.url must be an http(s) URL");
    if (!getAssociatedTokenAddressSync(mint, agent.sessionKey, true).equals(to)) throw new ClientError("an x402 payment is funded to the agent's own token account");
    if ((await sol.tokenAccountOwner(to)) && (await sol.tokenBalance(to)) > 0n) throw new ClientError("the agent's x402 account still holds an earlier payment; sweep it back first");
    await sol.ensureTokenAccount(mint, agent.sessionKey);
  }
  // paying someone who has never held this token: their associated token account is created first (the relay pays)
  else if (input.toOwner && !(await sol.tokenAccountOwner(to))) {
    const person = need(input.toOwner, "toOwner");
    if (!getAssociatedTokenAddressSync(mint, person, true).equals(to)) throw new ClientError("to is not toOwner's token account for this mint");
    await sol.ensureTokenAccount(mint, person);
  }
  const recipientOwner = seller ?? (await sol.tokenAccountOwner(to));
  const id = randomUUID();
  const summary = seller
    ? `x402: pay ${sol.fmt(mint, amount)} to ${sol.short(seller)} for ${hostOf(input.x402!.url)}`
    : `send ${sol.fmt(mint, amount)} to ${sol.short(recipientOwner ?? to)}`;
  store.insertOp({
    id, wallet: walletKey.toBase58(), agent_id: agentHex, nonce: Number(nonce), mint: mint.toBase58(), recipient: to.toBase58(),
    recipient_owner: recipientOwner?.toBase58() ?? null, amount: amount.toString(), deadline: Number(deadline), signature: Buffer.from(signature).toString("hex"),
    intent, source: "relay", status: "pending", summary, kind: seller ? "x402" : undefined,
  });
  const req: sol.TransferRequest = { wallet: walletKey, agent, mint, to, amount, nonce, deadline, signature };
  const limit = agent.limits.find((l) => l.mint.equals(mint));
  const needsCosign = !!limit && amount > limit.cosignAbove;

  // ---- the wallet is short but the owner lets it top up from their own wallet: the shortfall, pulled just before
  // paying (simulated together, so the agent's caps are checked as if the money were there)
  const top = await topUpFor(walletKey, mint, amount);
  // ---- simulate against the program (with the guardian's signature where the line needs it)
  const sim = await sol.simulate(req, needsCosign, top ?? undefined);
  if (!sim.ok) return blocked(id, wallet, agent, amount, mint, recipientOwner ?? to, sim);

  const signals = await scoreOp({ wallet, agent, agentHex, mint, amount, recipientOwner, recipient: to, intent });
  const score = total(signals);
  const reasons = signals.map((x) => x.text);
  store.updateOp(id, { score, reasons: JSON.stringify(reasons) });

  let verdict: "allow" | "hold" | "reject";
  let llm: LlmReview | null = null;
  if (score >= 70) verdict = "reject";
  else if (score >= 30) {
    const recent = store.recentOps(walletKey.toBase58(), agentHex, 3600).filter((o) => o.id !== id).slice(-6).reverse().map((o) => `${o.summary} [${o.status}]`);
    llm = await review({ template: templateText(agent), intent, summary, effects: [`-${sol.fmt(mint, amount)}`], signals: reasons, recent });
    verdict = llm ? llm.verdict : "hold";
    if (llm) store.updateOp(id, { llm: JSON.stringify(llm) });
    else reasons.push(llmEnabled() ? "AI review unavailable; held for the owner" : "AI review off; held for the owner");
  } else verdict = "allow";

  if (verdict === "reject") {
    const tx = await sol.guardianPause(walletKey, agent.address).catch(() => undefined);
    store.updateOp(id, { status: "rejected", verdict: "reject", reasons: JSON.stringify(reasons) });
    console.log(`[solana][guardian] paused "${agent.label}" on ${sol.short(walletKey)}: ${summary} — ${(llm?.reasons ?? reasons).join("; ")}`);
    return { id, status: "rejected", verdict: "reject", reasons: llm ? [...reasons, ...llm.reasons] : reasons, paused: true, llm, tx };
  }
  if (verdict === "hold") {
    store.updateOp(id, { status: "held", verdict: "hold", reasons: JSON.stringify(reasons) });
    return { id, status: "held", verdict: "hold", reasons: llm ? [...reasons, ...llm.reasons] : reasons, llm };
  }
  return execute(id, req, needsCosign, needsCosign ? "cosign" : "allow", reasons, llm, seller);
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url.slice(0, 60);
  }
};

/** What to pull from the owner's own wallet so the wallet can pay `amount` (null: it has enough, or can't top up). */
async function topUpFor(wallet: PublicKey, mint: PublicKey, amount: bigint): Promise<{ source: PublicKey; amount: bigint } | null> {
  const have = await sol.tokenBalance(sol.vaultAta(wallet, mint));
  if (have >= amount) return null;
  const f = await sol.readFunding(wallet, mint);
  const short = amount - have;
  return f && f.available >= short ? { source: f.source, amount: short } : null;
}

/** Pays. `seller`: an x402 payment's real recipient (the money itself goes to the agent's account, to pay them). */
async function execute(id: string, req: sol.TransferRequest, cosign: boolean, verdict: string, reasons: string[], llm?: LlmReview | null, seller?: PublicKey | null): Promise<SolResult> {
  try {
    // short of money and the owner lets the wallet top up from their own wallet: the guardian pulls the shortfall
    const top = await topUpFor(req.wallet, req.mint, req.amount);
    if (top) {
      const ftx = await sol.submitFund(req.wallet, req.mint, top.source, top.amount);
      reasons = [...reasons, `topped up ${sol.fmt(req.mint, top.amount)} from the owner's own wallet (tx ${ftx.slice(0, 8)}…)`];
    }
    const tx = await sol.submitTransfer(req, cosign);
    const who = seller ?? (await sol.tokenAccountOwner(req.to)) ?? req.to;
    store.addRecipient(req.wallet.toBase58(), who.toBase58());
    store.updateOp(id, { status: "confirmed", verdict, cosigned: cosign ? 1 : 0, tx, reasons: JSON.stringify(reasons) });
    return { id, status: "confirmed", verdict, reasons, tx, llm, remaining: await remainingOf(req.wallet, req.agent.agentId) };
  } catch (e: any) {
    store.updateOp(id, { status: "failed", verdict, error: e?.message ?? String(e) });
    return { id, status: "failed", verdict, reasons: [...reasons, e?.message ?? String(e)] };
  }
}

/** Refused by the program in simulation. An attack-shaped attempt (draining to an unknown address) also pauses the agent. */
async function blocked(id: string, wallet: sol.SolWallet, agent: sol.SolAgent, amount: bigint, mint: PublicKey, who: PublicKey, why: { name: string; human: string }): Promise<SolResult> {
  const reasons = [`blocked on-chain: ${why.human}`];
  let pause = false;
  if (!["AgentIsPaused", "AgentKilled", "PermissionExpired", "UnknownAgent"].includes(why.name)) {
    const balance = await sol.tokenBalance(sol.vaultAta(wallet.address, mint));
    const known = who.toBase58() === wallet.owner.toBase58() || store.isKnownRecipient(wallet.address.toBase58(), who.toBase58());
    if (!known && balance > 0n && amount * 2n >= balance) {
      pause = true;
      reasons.push(`drain pattern: tried to send ${Number((amount * 100n) / balance)}% of the wallet's ${sol.tokenByMint(mint)?.symbol ?? "tokens"} to unknown ${sol.short(who)}`);
    }
    const recentBlocked = store.recentOps(wallet.address.toBase58(), Buffer.from(agent.agentId).toString("hex"), 600).filter((o) => o.status === "blocked").length;
    if (recentBlocked >= 3) {
      pause = true;
      reasons.push(`${recentBlocked} blocked attempts in 10 minutes`);
    }
  }
  let tx: string | undefined;
  if (pause && agent.exists && !agent.paused) tx = await sol.guardianPause(wallet.address, agent.address).catch(() => undefined);
  store.updateOp(id, { status: pause ? "rejected" : "blocked", verdict: pause ? "reject" : "blocked", reasons: JSON.stringify(reasons), error: why.name });
  return { id, status: pause ? "rejected" : "blocked", verdict: pause ? "reject" : "blocked", reasons, paused: pause, tx };
}

/** The owner approves or denies a held payment, signing "Killswitch: approve|deny operation <id>" with their Solana key. */
export async function decide(id: string, approve: boolean, ownerSignature: string): Promise<SolResult> {
  const op = store.getOp(id);
  if (!op) throw new ClientError("unknown op");
  if (op.status !== "held") throw new ClientError(`op is ${op.status}, not held`);
  const walletKey = new PublicKey(op.wallet);
  const wallet = await sol.readWallet(walletKey);
  if (!wallet) throw new ClientError("wallet not found");
  const message = new TextEncoder().encode(`Killswitch: ${approve ? "approve" : "deny"} operation ${id}`);
  if (!ed25519.verify(sigBytes(ownerSignature), message, wallet.owner.toBytes())) throw new ClientError("signature is not from the wallet owner");
  const reasons: string[] = JSON.parse(op.reasons);
  if (!approve) {
    store.updateOp(id, { status: "denied", reasons: JSON.stringify([...reasons, "denied by owner"]) });
    return { id, status: "denied", verdict: "hold", reasons };
  }
  if (Date.now() / 1000 > op.deadline) {
    store.updateOp(id, { status: "failed", error: "deadline passed before approval" });
    throw new ClientError("the request's deadline passed; ask the agent to send it again");
  }
  const agent = await sol.readAgent(walletKey, Uint8Array.from(Buffer.from(op.agent_id, "hex")));
  if (!agent?.exists) throw new ClientError("this agent's permission was revoked; the payment can't run");
  if (agent.paused) throw new ClientError("this agent is paused; resume it first, then approve");
  if (op.kind === "swap") {
    const sreq: sol.SwapRequest = {
      wallet: walletKey, agent, sell: new PublicKey(op.mint), buy: new PublicKey(op.out_mint!), amountIn: BigInt(op.amount), minOut: BigInt(op.min_out!),
      nonce: BigInt(op.nonce), deadline: BigInt(op.deadline), signature: Uint8Array.from(Buffer.from(op.signature!, "hex")),
    };
    const l = agent.limits.find((x) => x.mint.equals(sreq.sell));
    const cos = !!l && sreq.amountIn > l.cosignAbove;
    return executeSwap(id, sreq, cos, cos ? "cosign" : "allow", [...reasons, "approved by owner"]);
  }
  const req: sol.TransferRequest = {
    wallet: walletKey, agent, mint: new PublicKey(op.mint), to: new PublicKey(op.recipient), amount: BigInt(op.amount), nonce: BigInt(op.nonce),
    deadline: BigInt(op.deadline), signature: Uint8Array.from(Buffer.from(op.signature!, "hex")),
  };
  const limit = agent.limits.find((l) => l.mint.equals(req.mint));
  const cosign = !!limit && req.amount > limit.cosignAbove;
  return execute(id, req, cosign, cosign ? "cosign" : "allow", [...reasons, "approved by owner"], null, op.kind === "x402" && op.recipient_owner ? new PublicKey(op.recipient_owner) : null);
}

// ------------------------------------------------------------------ x402 sweep
/**
 * Returns what is left in an agent's x402 account (a payment the seller never collected) to the wallet's vault. The
 * agent signs the transfer (the account is its own); the relay checks it is exactly that, adds its fee signature and
 * sends it, so the agent needs no SOL. Nothing else is co-signed this way.
 */
export async function sweepX402(input: { wallet: string; agentId: string; tx: string }): Promise<{ tx: string; amount: string }> {
  const walletKey = need(input.wallet, "wallet");
  const agent = await sol.readAgent(walletKey, agentIdBytes(input.agentId));
  if (!agent?.exists) throw new ClientError("agent has no permission on this wallet");
  const { Transaction, ComputeBudgetProgram } = await import("@solana/web3.js");
  const { TOKEN_PROGRAM_ID, decodeTransferCheckedInstruction, getAssociatedTokenAddressSync } = await import("@solana/spl-token");
  let tx: InstanceType<typeof Transaction>;
  try {
    tx = Transaction.from(Buffer.from(String(input.tx ?? ""), "base64"));
  } catch {
    throw new ClientError("not a Solana transaction");
  }
  if (!tx.feePayer?.equals(sol.relayer.publicKey)) throw new ClientError("the relayer must be the fee payer");
  const transfers = tx.instructions.filter((i) => i.programId.equals(TOKEN_PROGRAM_ID));
  if (transfers.length !== 1 || tx.instructions.some((i) => !i.programId.equals(TOKEN_PROGRAM_ID) && !i.programId.equals(ComputeBudgetProgram.programId))) {
    throw new ClientError("a sweep is one token transfer and nothing else");
  }
  let d: ReturnType<typeof decodeTransferCheckedInstruction>;
  try {
    d = decodeTransferCheckedInstruction(transfers[0]);
  } catch {
    throw new ClientError("a sweep is a TransferChecked");
  }
  const mint = d.keys.mint.pubkey;
  if (!sol.tokenByMint(mint)) throw new ClientError("not a token this wallet uses");
  if (!d.keys.owner.pubkey.equals(agent.sessionKey)) throw new ClientError("only the agent's own account is swept");
  if (!d.keys.source.pubkey.equals(getAssociatedTokenAddressSync(mint, agent.sessionKey, true))) throw new ClientError("not the agent's x402 account");
  if (!d.keys.destination.pubkey.equals(sol.vaultAta(walletKey, mint))) throw new ClientError("a sweep goes back to the wallet's vault only");
  // the relay pays this fee: only for a real amount the account holds
  if (d.data.amount <= 0n || (await sol.tokenBalance(d.keys.source.pubkey)) < d.data.amount) throw new ClientError("nothing to sweep");
  tx.partialSign(sol.relayer);
  if (!tx.verifySignatures()) throw new ClientError("the agent's signature is missing or wrong");
  const sig = await sol.conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
  const res = await sol.conn.confirmTransaction({ signature: sig, blockhash: tx.recentBlockhash!, lastValidBlockHeight: (await sol.conn.getBlockHeight()) + 150 }, "confirmed");
  if (res.value.err) throw new ClientError(`sweep failed on-chain: ${JSON.stringify(res.value.err)}`);
  console.log(`[solana][x402] swept ${sol.fmt(mint, d.data.amount)} from "${agent.label}" back to ${sol.short(walletKey)}`);
  return { tx: sig, amount: d.data.amount.toString() };
}

// ------------------------------------------------------------------ swaps
export type SolSwapInput = {
  wallet: string; agentId: string; sell: string; buy: string; amountIn: string; minOut: string; nonce: string | number; deadline: string | number;
  signature: string; intent?: string | null;
};

/** What a swap would give now, for the agent (and the app) to choose a minimum. */
export async function quoteSwap(sell: string, buy: string, amountIn: string) {
  if (!sol.dex) throw new ClientError("swaps are not available on this network yet");
  const [s, b] = [need(sell, "sell"), need(buy, "buy")];
  let amount: bigint;
  try {
    amount = BigInt(amountIn);
  } catch {
    throw new ClientError("amountIn must be a whole number of base units");
  }
  if (amount <= 0n) throw new ClientError("amountIn must be more than zero");
  const q = await sol.dex.quote(s, b, amount);
  return { sell: s.toBase58(), buy: b.toBase58(), amountIn: amount.toString(), out: q.out.toString(), text: `${sol.fmt(s, amount)} → ${sol.fmt(b, q.out)}`, dex: sol.dex.programId.toBase58() };
}

/** An agent's swap: checked, priced, scored, then swapped, held for the owner, or refused. The program measures the
 *  wallet around the exchange whatever happens here. */
export async function submitSwap(input: SolSwapInput): Promise<SolResult> {
  if (!sol.dex) throw new ClientError("swaps are not available on this network yet");
  const walletKey = need(input.wallet, "wallet");
  const sell = need(input.sell, "sell");
  const buy = need(input.buy, "buy");
  const agentId = agentIdBytes(input.agentId);
  const agentHex = Buffer.from(agentId).toString("hex");
  const signature = sigBytes(input.signature);
  let amountIn: bigint, minOut: bigint, nonce: bigint, deadline: bigint;
  try {
    [amountIn, minOut, nonce, deadline] = [BigInt(input.amountIn), BigInt(input.minOut), BigInt(input.nonce), BigInt(input.deadline)];
  } catch {
    throw new ClientError("amountIn, minOut, nonce and deadline must be whole numbers");
  }
  if (amountIn <= 0n || minOut <= 0n) throw new ClientError("amountIn and minOut must be more than zero");
  const intent = input.intent?.slice(0, 500) ?? null;

  const wallet = await sol.readWallet(walletKey);
  if (!wallet) throw new ClientError("not a Killswitch wallet on Solana");
  const agent = await sol.readAgent(walletKey, agentId);
  if (!agent || !agent.exists) throw new ClientError("agent has no permission on this wallet");
  const msg = swapMessage({ wallet: walletKey, agentId, sell, buy, amountIn, minOut, dex: sol.dex.programId, nonce, deadline });
  if (!ed25519.verify(signature, msg, agent.sessionKey.toBytes())) throw new ClientError("bad signature: not this agent's key, or not this swap");
  if (nonce !== agent.nonce) throw new ClientError(`stale or reused request (nonce ${nonce}, expected ${agent.nonce})`);

  const q = await sol.dex.quote(sell, buy, amountIn);
  const id = randomUUID();
  const summary = `swap ${sol.fmt(sell, amountIn)} for at least ${sol.fmt(buy, minOut)}`;
  store.insertOp({
    id, wallet: walletKey.toBase58(), agent_id: agentHex, nonce: Number(nonce), mint: sell.toBase58(), recipient: buy.toBase58(), recipient_owner: null,
    amount: amountIn.toString(), deadline: Number(deadline), signature: Buffer.from(signature).toString("hex"), intent, source: "relay", status: "pending", summary,
    kind: "swap", out_mint: buy.toBase58(), min_out: minOut.toString(), quote_out: q.out.toString(),
  });
  const req: sol.SwapRequest = { wallet: walletKey, agent, sell, buy, amountIn, minOut, nonce, deadline, signature };
  const limit = agent.limits.find((l) => l.mint.equals(sell));
  const needsCosign = !!limit && amountIn > limit.cosignAbove;

  await sol.readySwap(req);
  const sim = await sol.simulateSwap(req, needsCosign);
  if (!sim.ok) return blockedSwap(id, wallet, agent, sim);

  // ---- the rules: how much worse than the market price the agent accepts, cap use, speed, a stated reason
  const signals: Signal[] = [];
  const worse = q.out > 0n ? Number(((q.out - minOut) * 10_000n) / q.out) / 100 : 0;
  if (worse > 10) signals.push({ points: 45, text: `accepts ${worse.toFixed(1)}% less than the market price (${sol.fmt(buy, q.out)})` });
  else if (worse > 3) signals.push({ points: 30, text: `accepts ${worse.toFixed(1)}% less than the market price (${sol.fmt(buy, q.out)})` });
  if (limit) {
    const left = sol.remaining(limit);
    if (left > 0n && amountIn * 100n >= left * 80n) signals.push({ points: 25, text: `uses ${Number((amountIn * 100n) / left)}% of the remaining ${sol.fmt(sell, left)} cap` });
  }
  const recent = store.recentOps(walletKey.toBase58(), agentHex, 600);
  if (recent.length >= 5) signals.push({ points: 20, text: `${recent.length} operations in the last 10 minutes` });
  if (!intent) signals.push({ points: 10, text: "no stated intent" });
  const score = total(signals);
  const reasons = signals.map((x) => x.text);
  store.updateOp(id, { score, reasons: JSON.stringify(reasons) });

  let verdict: "allow" | "hold" | "reject";
  let llm: LlmReview | null = null;
  if (score >= 70) verdict = "reject";
  else if (score >= 30) {
    const past = store.recentOps(walletKey.toBase58(), agentHex, 3600).filter((o) => o.id !== id).slice(-6).reverse().map((o) => `${o.summary} [${o.status}]`);
    llm = await review({
      template: `${templateText(agent)}; may swap through the approved exchange`, intent, summary,
      effects: [`-${sol.fmt(sell, amountIn)}`, `+at least ${sol.fmt(buy, minOut)} (market now: ${sol.fmt(buy, q.out)})`], signals: reasons, recent: past,
    });
    verdict = llm ? llm.verdict : "hold";
    if (llm) store.updateOp(id, { llm: JSON.stringify(llm) });
    else reasons.push(llmEnabled() ? "AI review unavailable; held for the owner" : "AI review off; held for the owner");
  } else verdict = "allow";

  if (verdict === "reject") {
    const tx = await sol.guardianPause(walletKey, agent.address).catch(() => undefined);
    store.updateOp(id, { status: "rejected", verdict: "reject", reasons: JSON.stringify(reasons) });
    return { id, status: "rejected", verdict: "reject", reasons: llm ? [...reasons, ...llm.reasons] : reasons, paused: true, llm, tx };
  }
  if (verdict === "hold") {
    store.updateOp(id, { status: "held", verdict: "hold", reasons: JSON.stringify(reasons) });
    return { id, status: "held", verdict: "hold", reasons: llm ? [...reasons, ...llm.reasons] : reasons, llm };
  }
  return executeSwap(id, req, needsCosign, needsCosign ? "cosign" : "allow", reasons, llm);
}

async function executeSwap(id: string, req: sol.SwapRequest, cosign: boolean, verdict: string, reasons: string[], llm?: LlmReview | null): Promise<SolResult> {
  try {
    const r = await sol.submitSwap(req, cosign);
    store.updateOp(id, {
      status: "confirmed", verdict, cosigned: cosign ? 1 : 0, tx: r.tx, got: r.got.toString(), amount: r.spent.toString(), reasons: JSON.stringify(reasons),
      summary: `swapped ${sol.fmt(req.sell, r.spent)} for ${sol.fmt(req.buy, r.got)}`,
    });
    return { id, status: "confirmed", verdict, reasons, tx: r.tx, llm, remaining: await remainingOf(req.wallet, req.agent.agentId), got: sol.fmt(req.buy, r.got) };
  } catch (e: any) {
    store.updateOp(id, { status: "failed", verdict, error: e?.message ?? String(e) });
    return { id, status: "failed", verdict, reasons: [...reasons, e?.message ?? String(e)] };
  }
}

/** Refused by the program in simulation; three refused attempts in ten minutes pause the agent. */
async function blockedSwap(id: string, wallet: sol.SolWallet, agent: sol.SolAgent, why: { name: string; human: string }): Promise<SolResult> {
  const reasons = [`blocked on-chain: ${why.human}`];
  let pause = false;
  if (!["AgentIsPaused", "AgentKilled", "PermissionExpired", "UnknownAgent", "Slippage"].includes(why.name)) {
    const recentBlocked = store.recentOps(wallet.address.toBase58(), Buffer.from(agent.agentId).toString("hex"), 600).filter((o) => o.status === "blocked").length;
    if (recentBlocked >= 3) {
      pause = true;
      reasons.push(`${recentBlocked} blocked attempts in 10 minutes`);
    }
  }
  let tx: string | undefined;
  if (pause && agent.exists && !agent.paused) tx = await sol.guardianPause(wallet.address, agent.address).catch(() => undefined);
  store.updateOp(id, { status: pause ? "rejected" : "blocked", verdict: pause ? "reject" : "blocked", reasons: JSON.stringify(reasons), error: why.name });
  return { id, status: pause ? "rejected" : "blocked", verdict: pause ? "reject" : "blocked", reasons, paused: pause, tx };
}
