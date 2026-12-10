// Solana access for the relay: the Killswitch program, the relayer (submits agents' payments and pays the network
// fee) and the guardian (pauses agents, co-signs payments above an agent's co-sign line). Solana addresses are
// case-sensitive base58: never lowercase them.
import { readFileSync } from "node:fs";
import anchor from "@anchor-lang/core";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAccount, getAssociatedTokenAddressSync, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { KILLSWITCH_SOLANA_IDL, agentPda, ed25519Instruction, opMessage, swapMessage, swapRulesPda, vaultPda } from "../../../shared/solana.js";
import { makeDex, type DexConfig } from "./dex.js";

const { AnchorProvider, BN, Program, Wallet } = anchor;

export type SolToken = { symbol: string; mint: string; decimals: number; faucet?: boolean; name?: string };
/** $KILL staking and guardian bonds (solana/programs/ks_kill) */
export type SolStaking = { programId: string; mint: string; decimals: number; pool: string; registry: string };
export type SolDeployment = { cluster: string; rpc: string; programId: string; tokens: Record<string, SolToken>; dex?: DexConfig; staking?: SolStaking };

export const solDep: SolDeployment = JSON.parse(readFileSync(process.env.KS_SOLANA_DEPLOYMENT!, "utf8"));
export const conn = new Connection(process.env.KS_SOLANA_RPC ?? solDep.rpc, "confirmed");

function keypair(name: string): Keypair {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required for the Solana relay`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(v)));
}
export const relayer = keypair("KS_SOLANA_RELAYER_KEY");
// In production the guardian key lives in a KMS; here it is an env var, as on Base.
export const guardian = keypair("KS_SOLANA_GUARDIAN_KEY");
export const program = new Program(KILLSWITCH_SOLANA_IDL as any, new AnchorProvider(conn, new Wallet(relayer), { commitment: "confirmed" }));
/** The exchange agents may swap through (null: swaps are off on this relay). */
export const dex = makeDex(solDep.dex, conn);
const accounts = program.account as any;

export const bs58 = anchor.utils.bytes.bs58;
export const pk = (v: string) => {
  try {
    return new PublicKey(v);
  } catch {
    return null;
  }
};
export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export type SolLimit = { mint: PublicKey; maxPerPeriod: bigint; cosignAbove: bigint; period: number; windowStart: number; used: bigint };
export type SolAgent = {
  address: PublicKey; wallet: PublicKey; agentId: Uint8Array; label: string; sessionKey: PublicKey; validUntil: number;
  epoch: bigint; nonce: bigint; paused: boolean; exists: boolean; limits: SolLimit[];
};
export type SolWallet = { address: PublicKey; owner: PublicKey; guardian: PublicKey; epoch: bigint };

const big = (v: any) => BigInt(v.toString());
function toAgent(address: PublicKey, a: any): SolAgent {
  return {
    address, wallet: a.wallet, agentId: Uint8Array.from(a.agentId), label: a.label, sessionKey: a.sessionKey,
    validUntil: Number(a.validUntil.toString()), epoch: big(a.epoch), nonce: big(a.nonce), paused: a.paused, exists: a.exists,
    limits: a.limits.map((l: any) => ({
      mint: l.mint, maxPerPeriod: big(l.maxPerPeriod), cosignAbove: big(l.cosignAbove), period: Number(l.period.toString()),
      windowStart: Number(l.windowStart.toString()), used: big(l.used),
    })),
  };
}

export async function readWallet(address: PublicKey): Promise<SolWallet | null> {
  const w = await accounts.wallet.fetchNullable(address);
  return w ? { address, owner: w.owner, guardian: w.guardian, epoch: big(w.epoch) } : null;
}

/** The owner's wallets (the Wallet account's owner field sits right after the 8-byte discriminator). */
export async function listWallets(owner: PublicKey): Promise<PublicKey[]> {
  const all = await accounts.wallet.all([{ memcmp: { offset: 8, bytes: owner.toBase58() } }]);
  return all.map((x: any) => x.publicKey);
}

export async function readAgent(wallet: PublicKey, agentId: Uint8Array): Promise<SolAgent | null> {
  const address = agentPda(wallet, agentId);
  const a = await accounts.agent.fetchNullable(address);
  return a ? toAgent(address, a) : null;
}

export async function listAgents(wallet: PublicKey): Promise<SolAgent[]> {
  const all = await accounts.agent.all([{ memcmp: { offset: 8, bytes: wallet.toBase58() } }]);
  return all.map((x: any) => toAgent(x.publicKey, x.account));
}

/** What a limit allows right now (the window resets once its period has passed). */
export function remaining(l: SolLimit, now = Math.floor(Date.now() / 1000)) {
  const used = now >= l.windowStart + l.period ? 0n : l.used;
  return l.maxPerPeriod > used ? l.maxPerPeriod - used : 0n;
}

export const vaultAta = (wallet: PublicKey, mint: PublicKey) => getAssociatedTokenAddressSync(mint, vaultPda(wallet), true);

export async function tokenBalance(ata: PublicKey): Promise<bigint> {
  try {
    return (await getAccount(conn, ata)).amount;
  } catch {
    return 0n;
  }
}

/** The owner of a token account: the person a payment really goes to. */
export async function tokenAccountOwner(ata: PublicKey): Promise<PublicKey | null> {
  try {
    return (await getAccount(conn, ata)).owner;
  } catch {
    return null;
  }
}

export async function balances(wallet: PublicKey) {
  const out: Record<string, string> = {};
  for (const t of Object.values(solDep.tokens)) out[t.symbol] = (await tokenBalance(vaultAta(wallet, new PublicKey(t.mint)))).toString();
  return out;
}

export type TransferRequest = {
  wallet: PublicKey; agent: SolAgent; mint: PublicKey; to: PublicKey; amount: bigint; nonce: bigint; deadline: bigint; signature: Uint8Array;
};

/** The transaction the relay submits: the ed25519 check of the agent's signature, then agent_transfer. */
export async function buildTransfer(r: TransferRequest, cosign: boolean): Promise<Transaction> {
  const msg = opMessage({ wallet: r.wallet, agentId: r.agent.agentId, mint: r.mint, to: r.to, amount: r.amount, nonce: r.nonce, deadline: r.deadline });
  const tx: Transaction = await program.methods
    .agentTransfer(new BN(r.amount.toString()), new BN(r.nonce.toString()), new BN(r.deadline.toString()))
    .accounts({
      submitter: relayer.publicKey, wallet: r.wallet, agent: r.agent.address, swapRules: swapRulesPda(r.wallet, r.agent.agentId),
      mint: r.mint, from: vaultAta(r.wallet, r.mint), to: r.to,
      guardian: cosign ? guardian.publicKey : null, tokenProgram: TOKEN_PROGRAM_ID,
    } as any)
    .preInstructions([ed25519Instruction(r.agent.sessionKey, msg, r.signature)])
    .transaction();
  tx.feePayer = relayer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  return tx;
}

/** The program's own error from a failed simulation or send, by name (e.g. CapExceeded), and its message. */
export function programError(logs: string[] | null | undefined, fallback = "transaction failed"): { name: string; human: string } {
  const line = (logs ?? []).find((l) => /Error Code: \w+/.test(l));
  const name = line?.match(/Error Code: (\w+)/)?.[1];
  if (!name) return { name: "Unknown", human: fallback };
  const e = (KILLSWITCH_SOLANA_IDL as any).errors?.find((x: any) => x.name.toLowerCase() === name.toLowerCase().replace(/_/g, ""));
  return { name, human: e?.msg ?? name };
}

/** `fund`: the payment needs a top-up from the owner's own account first: simulated together, as it will run. */
export async function simulate(r: TransferRequest, cosign: boolean, fund?: { source: PublicKey; amount: bigint }): Promise<{ ok: true } | { ok: false; name: string; human: string }> {
  const tx = await buildTransfer(r, cosign);
  if (fund) tx.instructions.unshift(await fundIx(r.wallet, r.mint, fund.source, fund.amount));
  const res = await conn.simulateTransaction(tx, cosign || fund ? [relayer, guardian] : [relayer]);
  if (!res.value.err) return { ok: true };
  return { ok: false, ...programError(res.value.logs, JSON.stringify(res.value.err)) };
}

// serialize relayer / guardian transactions so they never race for the same recent blockhash and fee payer
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
}

export function submitTransfer(r: TransferRequest, cosign: boolean): Promise<string> {
  return serial(async () => {
    const tx = await buildTransfer(r, cosign);
    try {
      return await sendAndConfirmTransaction(conn, tx, cosign ? [relayer, guardian] : [relayer], { commitment: "confirmed" });
    } catch (e: any) {
      const pe = programError(e?.logs ?? e?.transactionLogs, String(e?.message ?? e).split("\n")[0]);
      throw Object.assign(new Error(pe.human), { code: pe.name });
    }
  });
}

/** The guardian stops an agent on-chain (the relayer pays the fee). */
export function guardianPause(wallet: PublicKey, agent: PublicKey): Promise<string> {
  return serial(() => program.methods.pause().accounts({ signer: guardian.publicKey, wallet, agent } as any).signers([guardian]).rpc());
}

// ------------------------------------------------------------------ funding from the owner's own wallet
/** The owner lets this wallet top itself up from their own token account (Phantom, Solflare…): how, and how much now. */
export type Funding = {
  mint: PublicKey; source: PublicKey; maxPerPeriod: bigint; period: number; usedThisPeriod: bigint; resetsAt: number;
  /** what the owner's account still lets the vault take (the approve), and holds */
  approved: bigint; sourceBalance: bigint;
  /** whose account it is: the owner's login wallet, or another wallet of theirs (e.g. Solflare) */
  sourceOwner: PublicKey | null;
  /** what a payment could pull right now: the least of what's left today, the approve, and the balance */
  available: bigint;
};
export const fundingPda = (wallet: PublicKey, mint: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("funding"), wallet.toBuffer(), mint.toBuffer()], program.programId)[0];

export async function readFunding(wallet: PublicKey, mint: PublicKey): Promise<Funding | null> {
  const f = await accounts.fundingSource?.fetchNullable(fundingPda(wallet, mint)).catch(() => null);
  if (!f) return null;
  const now = Math.floor(Date.now() / 1000);
  const fresh = now >= f.windowStart.toNumber() + f.period.toNumber();
  const used = fresh ? 0n : BigInt(f.used.toString());
  const max = BigInt(f.maxPerPeriod.toString());
  const src = await getAccount(conn, f.source).catch(() => null);
  const approved = src && src.delegate?.equals(vaultPda(wallet)) ? src.delegatedAmount : 0n;
  const sourceBalance = src?.amount ?? 0n;
  const left = max > used ? max - used : 0n;
  const available = [left, approved, sourceBalance].reduce((a, b) => (a < b ? a : b));
  return {
    mint, source: f.source, maxPerPeriod: max, period: f.period.toNumber(), usedThisPeriod: used,
    resetsAt: fresh ? now + f.period.toNumber() : f.windowStart.toNumber() + f.period.toNumber(), approved, sourceBalance, available,
    sourceOwner: src?.owner ?? null,
  };
}

const fundIx = (wallet: PublicKey, mint: PublicKey, source: PublicKey, amount: bigint) =>
  program.methods.fund(new BN(amount.toString()))
    .accounts({ guardian: guardian.publicKey, wallet, funding: fundingPda(wallet, mint), vault: vaultPda(wallet), mint, source, to: vaultAta(wallet, mint), tokenProgram: TOKEN_PROGRAM_ID } as any)
    .instruction();

/** The guardian pulls `amount` from the owner's account into the wallet (the relayer pays the fee). */
export function submitFund(wallet: PublicKey, mint: PublicKey, source: PublicKey, amount: bigint): Promise<string> {
  return serial(async () => {
    const ix = await fundIx(wallet, mint, source, amount);
    const tx = new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(relayer.publicKey, vaultAta(wallet, mint), vaultPda(wallet), mint), ix);
    tx.feePayer = relayer.publicKey;
    try {
      return await sendAndConfirmTransaction(conn, tx, [relayer, guardian], { commitment: "confirmed" });
    } catch (e: any) {
      const pe = programError(e?.logs ?? e?.transactionLogs, String(e?.message ?? e).split("\n")[0]);
      throw Object.assign(new Error(pe.human), { code: pe.name });
    }
  });
}

/** A person's token account for a mint (their associated token account): created by the relayer if it doesn't exist
 *  yet, so an agent can pay someone who has never held the token. Returns the account. */
export function ensureTokenAccount(mint: PublicKey, person: PublicKey): Promise<PublicKey> {
  const ata = getAssociatedTokenAddressSync(mint, person, true);
  return serial(async () => {
    if (await conn.getAccountInfo(ata)) return ata;
    const tx = new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(relayer.publicKey, ata, person, mint));
    await sendAndConfirmTransaction(conn, tx, [relayer], { commitment: "confirmed" });
    return ata;
  });
}

/** Testnet: a little SOL for a new owner, so their wallet app can pay for creating a wallet and granting agents. */
export function sendSol(to: PublicKey, sol: number): Promise<string> {
  return serial(() =>
    sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: relayer.publicKey, toPubkey: to, lamports: Math.round(sol * LAMPORTS_PER_SOL) })), [relayer], { commitment: "confirmed" }),
  );
}
export const solBalance = async (who: PublicKey) => (await conn.getBalance(who)) / LAMPORTS_PER_SOL;

// ------------------------------------------------------------------ swaps
export type SwapRules = { dexProgram: PublicKey; buyMints: PublicKey[] };
export async function readSwapRules(wallet: PublicKey, agentId: Uint8Array): Promise<SwapRules | null> {
  const r = await accounts.swapRules.fetchNullable(swapRulesPda(wallet, agentId));
  return r ? { dexProgram: r.dexProgram, buyMints: r.buyMints } : null;
}

export type SwapRequest = {
  wallet: PublicKey; agent: SolAgent; sell: PublicKey; buy: PublicKey; amountIn: bigint; minOut: bigint; nonce: bigint; deadline: bigint; signature: Uint8Array;
};

/** The swap transaction: the agent's signature check, then agent_swap with the exchange's own accounts after it.
 *  (The wallet's account for what it buys is made beforehand, once: see readySwap. Inside the swap it would push a
 *  guardian-co-signed swap past Solana's 1,232-byte transaction limit. Jupiter's routes on mainnet will need address
 *  lookup tables for the same reason.) */
export async function buildSwap(r: SwapRequest, cosign: boolean): Promise<Transaction> {
  if (!dex) throw new Error("swaps are not configured on this relay");
  const vault = vaultPda(r.wallet);
  const msg = swapMessage({ wallet: r.wallet, agentId: r.agent.agentId, sell: r.sell, buy: r.buy, amountIn: r.amountIn, minOut: r.minOut, dex: dex.programId, nonce: r.nonce, deadline: r.deadline });
  const d = dex.instruction(r.sell, r.buy, r.amountIn, r.minOut, vault);
  const vaultOut = vaultAta(r.wallet, r.buy);
  const tx: Transaction = await program.methods
    .agentSwap(new BN(r.amountIn.toString()), new BN(r.minOut.toString()), new BN(r.nonce.toString()), new BN(r.deadline.toString()), d.data)
    .accounts({
      submitter: relayer.publicKey, wallet: r.wallet, agent: r.agent.address, swapRules: swapRulesPda(r.wallet, r.agent.agentId), vault,
      inMint: r.sell, outMint: r.buy, vaultIn: vaultAta(r.wallet, r.sell), vaultOut, dexProgram: dex.programId,
      guardian: cosign ? guardian.publicKey : null,
    } as any)
    .remainingAccounts(d.accounts)
    .preInstructions([ed25519Instruction(r.agent.sessionKey, msg, r.signature)])
    .transaction();
  tx.feePayer = relayer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  return tx;
}

/** The wallet's token account for what it buys, made once (the relay pays the small deposit). */
export const readySwap = (r: { wallet: PublicKey; buy: PublicKey }) => ensureTokenAccount(r.buy, vaultPda(r.wallet));

export async function simulateSwap(r: SwapRequest, cosign: boolean): Promise<{ ok: true } | { ok: false; name: string; human: string }> {
  const tx = await buildSwap(r, cosign);
  const res = await conn.simulateTransaction(tx, cosign ? [relayer, guardian] : [relayer]);
  if (!res.value.err) return { ok: true };
  const pe = programError(res.value.logs, JSON.stringify(res.value.err));
  // the exchange's own refusal (its price moved past the minimum)
  if (pe.name === "Unknown" && (res.value.logs ?? []).some((l) => /Slippage|less than the minimum/.test(l))) return { ok: false, name: "Slippage", human: "the price moved: the exchange would give less than the minimum" };
  return { ok: false, ...pe };
}

const events = new anchor.EventParser(program.programId, new anchor.BorshCoder(KILLSWITCH_SOLANA_IDL as any));
/** Send the swap; what it really spent and got, from the program's event. */
export function submitSwap(r: SwapRequest, cosign: boolean): Promise<{ tx: string; spent: bigint; got: bigint }> {
  return serial(async () => {
    const tx = await buildSwap(r, cosign);
    let sig: string;
    try {
      sig = await sendAndConfirmTransaction(conn, tx, cosign ? [relayer, guardian] : [relayer], { commitment: "confirmed" });
    } catch (e: any) {
      const pe = programError(e?.logs ?? e?.transactionLogs, String(e?.message ?? e).split(String.fromCharCode(10))[0]);
      throw Object.assign(new Error(pe.human), { code: pe.name });
    }
    const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    for (const ev of events.parseLogs(t?.meta?.logMessages ?? [])) {
      if (ev.name.toLowerCase() === "agentswapped") return { tx: sig, spent: BigInt((ev.data as any).spent.toString()), got: BigInt((ev.data as any).got.toString()) };
    }
    return { tx: sig, spent: r.amountIn, got: r.minOut };
  });
}

/** Testnet: mint test tokens into a wallet's vault (the relayer is the test token's mint authority). */
export function faucet(wallet: PublicKey, token: SolToken, amount: bigint): Promise<string> {
  return serial(async () => {
    const mint = new PublicKey(token.mint);
    const ata = await getOrCreateAssociatedTokenAccount(conn, relayer, mint, vaultPda(wallet), true);
    return mintTo(conn, relayer, mint, ata.address, relayer, amount);
  });
}

export const tokenByMint = (mint: PublicKey | string) => Object.values(solDep.tokens).find((t) => t.mint === mint.toString());
export function fmt(mint: PublicKey | string, v: bigint) {
  const t = tokenByMint(mint);
  if (!t) return `${v} units of ${mint.toString().slice(0, 4)}…`;
  const s = (Number(v) / 10 ** t.decimals).toLocaleString("en-US", { maximumFractionDigits: t.decimals });
  return `${s} ${t.symbol}`;
}
export const short = (a: PublicKey | string) => {
  const s = a.toString();
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
};
