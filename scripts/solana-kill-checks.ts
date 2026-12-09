// $KILL staking and guardian bonds on Solana devnet (solana/programs/ks_kill), live: sets the pool and the registry up
// for Solana $KILL if needed (testnet rules: 2-minute waits, 1-hour challenge window; otherwise Base's placeholders),
// then checks them for real:
//   staking   1. stake 1,000 KILL  2. rewards accrue and are claimed  3. unstake waits out the delay, then returns all
//   bonds     4. an unapproved guardian can't bond  5. approved + bonded = active  6. a case blocks the exit and can't
//             run early  ("execute" later, after the window: the victim is paid first, the rest to the treasury)
//   KS_SOLANA_RPC=… KS_SOLANA_ADMIN=<keypair file> npx tsx scripts/solana-kill-checks.ts            (setup + checks)
//   KS_SOLANA_RPC=… KS_SOLANA_ADMIN=<keypair file> npx tsx scripts/solana-kill-checks.ts execute    (the pending case)
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import anchor from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, getOrCreateAssociatedTokenAccount } from "@solana/spl-token";

const { AnchorProvider, BN, Program, Wallet } = anchor;
const IDL = JSON.parse(readFileSync(new URL("../solana/ks_kill.idl.json", import.meta.url), "utf8"));
const OFT = JSON.parse(readFileSync(new URL("../token/solana-oft-testnet.json", import.meta.url), "utf8"));
const STATE = process.env.KS_KILL_STATE ?? "/tmp/ks-kill-checks.json"; // the pending case (devnet throwaway keys)
const KILL = 1_000_000_000n;
const conn = new Connection(process.env.KS_SOLANA_RPC ?? "https://api.devnet.solana.com", "confirmed");
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.KS_SOLANA_ADMIN!, "utf8"))));
const program = new Program(IDL, new AnchorProvider(conn, new Wallet(admin), { commitment: "confirmed" }));
const pid = program.programId;
const mint = new PublicKey(OFT.mint);
const pda = (...s: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(s, pid)[0];
const pool = pda(Buffer.from("pool"), mint.toBuffer());
const poolVault = pda(Buffer.from("pool_vault"), pool.toBuffer());
const registry = pda(Buffer.from("registry"), mint.toBuffer());
const bondVault = pda(Buffer.from("bond_vault"), registry.toBuffer());
const stakePda = (o: PublicKey) => pda(Buffer.from("stake"), pool.toBuffer(), o.toBuffer());
const guardianPda = (g: PublicKey) => pda(Buffer.from("guardian"), registry.toBuffer(), g.toBuffer());
const casePda = (id: number) => pda(Buffer.from("case"), registry.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8));
const adminAta = getAssociatedTokenAddressSync(mint, admin.publicKey);
const bal = async (a: PublicKey) => BigInt((await conn.getTokenAccountBalance(a).catch(() => ({ value: { amount: "0" } }))).value.amount);
const fmt = (n: bigint) => (Number(n) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 });
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const results: [string, boolean, string][] = [];
const rec = (n: string, ok: boolean, got: string) => {
  results.push([n, ok, got]);
  console.log(`   ${ok ? "PASS" : "FAIL"}  ${got}`);
};
const fails = async (p: Promise<unknown>, name: string) => {
  try {
    await p;
    return false;
  } catch (e) {
    return String((e as Error).message ?? e).includes(name) || JSON.stringify((e as any).logs ?? "").includes(name);
  }
};
const m = program.methods as any;
const fund = async (to: PublicKey, lamports: number) => sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: to, lamports })), [admin]);

// ------------------------------------------------------------------ setup (once)
if (!(await conn.getAccountInfo(pool))) {
  await m.initPool(new BN(120)).accounts({ admin: admin.publicKey, mint, pool, vault: poolVault, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
  console.log(`staking pool set up: ${pool.toBase58()} (unstake wait 2 min on testnet)`);
}
if (!(await conn.getAccountInfo(registry))) {
  await m.initRegistry(new BN((100_000n * KILL).toString()), new BN(120), new BN(3600), 5000, admin.publicKey)
    .accounts({ admin: admin.publicKey, mint, registry, vault: bondVault, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
  console.log(`guardian registry set up: ${registry.toBase58()} (bond 100,000 KILL, exit wait 2 min, challenge window 1 h, up to 50% a case)`);
}

if (process.argv[2] === "execute") {
  // ------------------------------------------------------------------ the pending case, after its window
  const st = JSON.parse(readFileSync(STATE, "utf8"));
  const g = Keypair.fromSecretKey(Uint8Array.from(st.guardian));
  const victim = new PublicKey(st.victim);
  const victimAta = (await getOrCreateAssociatedTokenAccount(conn, admin, mint, victim)).address;
  const gAta = (await getOrCreateAssociatedTokenAccount(conn, admin, mint, g.publicKey)).address;
  const [v0, t0] = [await bal(victimAta), await bal(adminAta)];
  console.log(`[7] EXECUTE case ${st.case} (10% of the 100,000 bond; the victim lost 1,000)`);
  await m.execute().accounts({ registry, case: casePda(st.case), guardian: guardianPda(g.publicKey), mint, vault: bondVault, victimAccount: victimAta, treasuryAccount: adminAta, tokenProgram: TOKEN_PROGRAM_ID }).rpc();
  const [dv, dt] = [(await bal(victimAta)) - v0, (await bal(adminAta)) - t0];
  rec("slash executed", dv === 1_000n * KILL && dt === 9_000n * KILL, `victim +${fmt(dv)}, treasury +${fmt(dt)}`);
  await m.withdrawBond().accounts({ signer: g.publicKey, registry, guardian: guardianPda(g.publicKey), mint, vault: bondVault, to: gAta, tokenProgram: TOKEN_PROGRAM_ID }).signers([g]).rpc();
  rec("guardian leaves with the rest", (await bal(gAta)) === 90_000n * KILL, `guardian got back ${fmt(await bal(gAta))} KILL`);
} else {
  // ------------------------------------------------------------------ staking
  console.log(`[1] STAKE 1,000 KILL (admin holds ${fmt(await bal(adminAta))})`);
  const a0 = await bal(adminAta);
  await m.stake(new BN((1_000n * KILL).toString())).accounts({ owner: admin.publicKey, pool, stake: stakePda(admin.publicKey), mint, from: adminAta, vault: poolVault, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
  const s = await (program.account as any).stakeAccount.fetch(stakePda(admin.publicKey));
  rec("staked", BigInt(s.staked.toString()) >= 1_000n * KILL && a0 - (await bal(adminAta)) === 1_000n * KILL, `staked ${fmt(BigInt(s.staked.toString()))} KILL`);

  console.log(`[2] REWARDS: 100 KILL over 5 minutes, claimed after ~1 minute`);
  await m.addRewards(new BN((100n * KILL).toString()), new BN(300)).accounts({ admin: admin.publicKey, pool, mint, from: adminAta, vault: poolVault, tokenProgram: TOKEN_PROGRAM_ID }).rpc();
  await sleep(60);
  const before = await bal(adminAta);
  await m.claim().accounts({ owner: admin.publicKey, pool, stake: stakePda(admin.publicKey), mint, vault: poolVault, to: adminAta, tokenProgram: TOKEN_PROGRAM_ID }).rpc();
  const got = (await bal(adminAta)) - before;
  rec("rewards claimed", got > 10n * KILL && got < 40n * KILL, `claimed ${fmt(got)} KILL after ~60 s (expected about 20)`);

  console.log(`[3] UNSTAKE: waits 2 minutes, then everything comes back`);
  const staked = BigInt((await (program.account as any).stakeAccount.fetch(stakePda(admin.publicKey))).staked.toString());
  await m.requestUnstake(new BN(staked.toString())).accounts({ owner: admin.publicKey, pool, stake: stakePda(admin.publicKey) }).rpc();
  const early = await fails(m.withdraw().accounts({ owner: admin.publicKey, pool, stake: stakePda(admin.publicKey), mint, vault: poolVault, to: adminAta, tokenProgram: TOKEN_PROGRAM_ID }).rpc(), "NotReady");
  await sleep(125);
  const w0 = await bal(adminAta);
  await m.withdraw().accounts({ owner: admin.publicKey, pool, stake: stakePda(admin.publicKey), mint, vault: poolVault, to: adminAta, tokenProgram: TOKEN_PROGRAM_ID }).rpc();
  const back = (await bal(adminAta)) - w0;
  rec("unstake waits, then returns all", early && back === staked, `refused before the wait: ${early}; got back ${fmt(back)} KILL`);

  // ------------------------------------------------------------------ guardian bonds
  const g = Keypair.generate();
  await fund(g.publicKey, 20_000_000);
  console.log(`[4] AN UNAPPROVED GUARDIAN CAN'T BOND (guardian ${g.publicKey.toBase58()})`);
  const bondIx = () => m.bond(new BN((100_000n * KILL).toString())).accounts({ payer: admin.publicKey, registry, guardianKey: g.publicKey, guardian: guardianPda(g.publicKey), mint, from: adminAta, vault: bondVault, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
  rec("unapproved refused", await fails(bondIx(), "NotApproved"), "bond refused: not approved");

  console.log(`[5] APPROVED AND BONDED 100,000 KILL = ACTIVE`);
  await m.setApproved(true).accounts({ admin: admin.publicKey, registry, guardianKey: g.publicKey, guardian: guardianPda(g.publicKey), systemProgram: SystemProgram.programId }).rpc();
  await bondIx();
  const gs = await (program.account as any).guardianAccount.fetch(guardianPda(g.publicKey));
  const reg = await (program.account as any).registry.fetch(registry);
  const active = BigInt(gs.bond.toString()) >= BigInt(reg.bondAmount.toString()) && (reg.openToAll || gs.approved) && gs.exitReadyAt.toNumber() === 0;
  rec("active guardian", active, `bond ${fmt(BigInt(gs.bond.toString()))} KILL, approved ${gs.approved}, active ${active}`);

  console.log(`[6] A CASE: 10% of the bond, the victim lost 1,000; the guardian tries to leave`);
  const victim = Keypair.generate().publicKey;
  const id = Number(reg.caseCount.toString());
  await m.propose(1000, victim, new BN((1_000n * KILL).toString()), "devnet check: missed co-sign review (test)")
    .accounts({ slasher: admin.publicKey, registry, guardian: guardianPda(g.publicKey), case: casePda(id), systemProgram: SystemProgram.programId }).rpc();
  await m.requestExit().accounts({ signer: g.publicKey, registry, guardian: guardianPda(g.publicKey) }).signers([g]).rpc();
  const gAta = (await getOrCreateAssociatedTokenAccount(conn, admin, mint, g.publicKey)).address;
  const victimAta = (await getOrCreateAssociatedTokenAccount(conn, admin, mint, victim)).address;
  const tooEarly = await fails(m.execute().accounts({ registry, case: casePda(id), guardian: guardianPda(g.publicKey), mint, vault: bondVault, victimAccount: victimAta, treasuryAccount: adminAta, tokenProgram: TOKEN_PROGRAM_ID }).rpc(), "TooEarly");
  await sleep(125);
  const underCase = await fails(m.withdrawBond().accounts({ signer: g.publicKey, registry, guardian: guardianPda(g.publicKey), mint, vault: bondVault, to: gAta, tokenProgram: TOKEN_PROGRAM_ID }).signers([g]).rpc(), "UnderCase");
  const c = await (program.account as any).case.fetch(casePda(id));
  rec("case blocks the exit, can't run early", tooEarly && underCase, `execute before the window refused: ${tooEarly}; exit refused under the case: ${underCase}; executable at ${new Date(c.executableAt.toNumber() * 1000).toISOString()}`);
  writeFileSync(STATE, JSON.stringify({ case: id, guardian: Array.from(g.secretKey), victim: victim.toBase58(), executableAt: c.executableAt.toNumber() }));
  console.log(`   pending case saved; run with "execute" after ${new Date(c.executableAt.toNumber() * 1000).toISOString()}`);
}

console.log(`\nSUMMARY (program ${pid.toBase58()})`);
for (const [n, ok, g] of results) console.log(`  ${ok ? "PASS" : "FAIL"}  ${n.padEnd(38)} ${g}`);
process.exit(results.every((r) => r[1]) ? 0 : 1);
