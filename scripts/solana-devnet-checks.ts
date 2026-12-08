// Killswitch on Solana devnet, live: a test token, a protected wallet holding 1,000 of it, an agent allowed 50 a day
// (guardian co-signs above 20); the relay (here: the deployer) submits every agent payment and pays the fee.
//   1. a payment within the cap goes through; the agent holds no SOL
//   2. over the cap: refused on-chain, nothing moves
//   3. above the co-sign line: refused without the guardian, paid with it
//   4. a request signed by another key: refused
//   5. the guardian pauses the agent: refused; only the owner resumes it; it pays again
//   6. kill-all: refused
//   KS_SOLANA_KEYPAIR=~/.config/solana/id.json npx tsx scripts/solana-devnet-checks.ts
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import anchor from "@anchor-lang/core"; // CommonJS package: read its parts from the default export

const { AnchorProvider, BN, Program, Wallet } = anchor;
type BN = InstanceType<typeof anchor.BN>;
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createMint, getAccount, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { KILLSWITCH_SOLANA_IDL, agentPda, swapRulesPda, ed25519Instruction, opMessage, signOp, vaultPda, walletPda } from "../shared/solana.js";

const RPC = process.env.KS_SOLANA_RPC ?? "https://api.devnet.solana.com";
const conn = new Connection(RPC, "confirmed");
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KS_SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME ?? ""), "utf8"))));
const provider = new AnchorProvider(conn, new Wallet(owner), { commitment: "confirmed" });
const program = new Program(KILLSWITCH_SOLANA_IDL as any, provider);
const relay = owner; // stands in for the Killswitch relay: submits and pays fees
const guardian = Keypair.generate();
const agentKey = Keypair.generate();
const stranger = Keypair.generate();
const USDC = 1_000_000n;
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const results: [string, boolean, string][] = [];
const record = (t: string, pass: boolean, got: string) => {
  results.push([t, pass, got]);
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};

console.log(`Killswitch on Solana devnet · program ${program.programId.toBase58()} · owner/relay ${owner.publicKey.toBase58()}`);

// ------------------------------------------------------------------ setup
const mint = await createMint(conn, owner, owner.publicKey, null, 6);
const salt = randomBytes(32);
const wallet = walletPda(owner.publicKey, salt);
const vault = vaultPda(wallet);
await program.methods.createWallet([...salt], guardian.publicKey).accounts({ owner: owner.publicKey }).rpc();
const vaultAta = (await getOrCreateAssociatedTokenAccount(conn, owner, mint, vault, true)).address;
await mintTo(conn, owner, mint, vaultAta, owner, 1_000n * USDC);
const vendorAta = (await getOrCreateAssociatedTokenAccount(conn, owner, mint, Keypair.generate().publicKey)).address;
const agentId = randomBytes(32);
const agent = agentPda(wallet, agentId);
const validUntil = new BN(Math.floor(Date.now() / 1000) + 86400);
await program.methods
  .grant([...agentId], "Payments bot", agentKey.publicKey, validUntil, [{ mint, maxPerPeriod: new BN(50_000_000), cosignAbove: new BN(20_000_000), period: new BN(86400) }])
  .accounts({ owner: owner.publicKey, wallet })
  .rpc();
console.log(`wallet ${wallet.toBase58()} · 1,000 test USDC (mint ${mint.toBase58()}) · agent "Payments bot": 50/day, co-sign above 20`);

const bal = async (ata: PublicKey) => (await getAccount(conn, ata)).amount;
const nonceOf = async () => BigInt(((await (program.account as any).agent.fetch(agent)).nonce as BN).toString());

/** An agent payment as the relay submits it: the agent signs the request, the relay pays the fee. */
async function pay(amount: bigint, opts: { signer?: Keypair; guardian?: Keypair } = {}) {
  const nonce = await nonceOf();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const msg = opMessage({ wallet, agentId, mint, to: vendorAta, amount, nonce, deadline });
  const signer = opts.signer ?? agentKey;
  const sig = signOp(signer.secretKey, msg);
  const b = program.methods
    .agentTransfer(new BN(amount.toString()), new BN(nonce.toString()), new BN(deadline.toString()))
    .accounts({
      submitter: relay.publicKey, wallet, agent, swapRules: swapRulesPda(wallet, agentId), mint, from: vaultAta, to: vendorAta,
      guardian: opts.guardian?.publicKey ?? null, tokenProgram: TOKEN_PROGRAM_ID,
    } as any)
    .preInstructions([ed25519Instruction(signer.publicKey, msg, sig)]);
  if (opts.guardian) b.signers([opts.guardian]);
  try {
    return { ok: true as const, sig: await b.rpc() };
  } catch (e: any) {
    const code = e?.error?.errorCode?.code ?? (String(e?.message ?? e).match(/Error Code: (\w+)/)?.[1]) ?? String(e?.message ?? e).split("\n")[0];
    return { ok: false as const, error: code };
  }
}

// ------------------------------------------------------------------ 1
console.log(`\n[1] PAY 10 USDC (within the cap)`);
let r = await pay(10n * USDC);
record("Within the cap", r.ok && (await bal(vendorAta)) === 10n * USDC && (await conn.getBalance(agentKey.publicKey)) === 0,
  r.ok ? `paid; vendor has 10; agent SOL 0 · ${explorer(r.sig)}` : `refused: ${r.error}`);

// ------------------------------------------------------------------ 2
console.log(`\n[2] PAY 45 USDC (10 used of 50: over the cap)`);
r = await pay(45n * USDC, { guardian });
record("Over the cap", !r.ok && /CapExceeded/.test(r.error) && (await bal(vendorAta)) === 10n * USDC, r.ok ? "PAID (wrong)" : `refused: ${r.error}; nothing moved`);

// ------------------------------------------------------------------ 3
console.log(`\n[3] PAY 25 USDC (above the 20 co-sign line)`);
r = await pay(25n * USDC);
const without = r.ok ? "paid (wrong)" : r.error;
r = await pay(25n * USDC, { guardian });
record("Co-sign line", /CosignRequired/.test(without) && r.ok && (await bal(vendorAta)) === 35n * USDC, `without guardian: ${without}; with guardian: ${r.ok ? "paid" : r.error}`);

// ------------------------------------------------------------------ 4
console.log(`\n[4] A REQUEST SIGNED BY ANOTHER KEY (a stolen-key attempt)`);
r = await pay(USDC, { signer: stranger });
record("Wrong key", !r.ok && /BadSignature/.test(r.error), r.ok ? "PAID (wrong)" : `refused: ${r.error}`);

// ------------------------------------------------------------------ 5
console.log(`\n[5] THE GUARDIAN PAUSES THE AGENT; ONLY THE OWNER RESUMES IT`);
await program.methods.pause().accounts({ signer: guardian.publicKey, wallet, agent }).signers([guardian]).rpc();
r = await pay(USDC);
const paused = r.ok ? "paid (wrong)" : r.error;
let guardianResume = "resumed (wrong)";
try {
  await program.methods.unpause().accounts({ owner: guardian.publicKey, wallet, agent } as any).signers([guardian]).rpc();
} catch (e: any) {
  guardianResume = e?.error?.errorCode?.code ?? "refused";
}
await program.methods.unpause().accounts({ owner: owner.publicKey, wallet, agent } as any).rpc();
r = await pay(USDC);
record("Pause / resume", /AgentIsPaused/.test(paused) && /NotOwner|refused|ConstraintHasOne/.test(guardianResume) && r.ok,
  `paused: ${paused}; guardian resume: ${guardianResume}; owner resumed, paid: ${r.ok}`);

// ------------------------------------------------------------------ 6
console.log(`\n[6] KILL ALL`);
await program.methods.killAll().accounts({ owner: owner.publicKey, wallet } as any).rpc();
r = await pay(USDC);
record("Kill all", !r.ok && /AgentKilled/.test(r.error), r.ok ? "PAID (wrong)" : `refused: ${r.error}`);

console.log(`\nSUMMARY · vendor received ${Number(await bal(vendorAta)) / 1e6} USDC · wallet holds ${Number(await bal(vaultAta)) / 1e6}`);
for (const [t, p, g] of results) console.log(`  ${p ? "PASS" : "FAIL"}  ${t.padEnd(16)} ${g}`);
process.exit(results.every((x) => x[1]) ? 0 : 1);
