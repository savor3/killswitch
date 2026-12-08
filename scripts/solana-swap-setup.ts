// One-time devnet setup for swaps: a test SOL token (9 decimals; the relayer mints it, like the test USDC), a USDC/SOL
// pool on the Killswitch test exchange at 150 USDC a SOL, filled with test liquidity, and the deployment file updated
// (tokens.SOL, dex). Jupiter, the real router, runs only on mainnet.
//   KS_SOLANA_RELAYER_KEY='[…]' KS_SOLANA_RPC=… KS_DEP=deployments/solana-devnet.json npx tsx scripts/solana-swap-setup.ts
import { readFileSync, writeFileSync } from "node:fs";
import anchor from "@anchor-lang/core";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import testdexIdl from "../solana/ks_testdex.idl.json";

const { AnchorProvider, BN, Program, Wallet } = anchor;
const depPath = process.env.KS_DEP ?? "deployments/solana-devnet.json";
const dep = JSON.parse(readFileSync(depPath, "utf8"));
const conn = new Connection(process.env.KS_SOLANA_RPC ?? dep.rpc, "confirmed");
const relayer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.KS_SOLANA_RELAYER_KEY!)));
const dex = new Program(testdexIdl as any, new AnchorProvider(conn, new Wallet(relayer), { commitment: "confirmed" }));
const usdc = new PublicKey(dep.tokens.USDC.mint);

let sol: PublicKey;
if (dep.tokens.SOL) sol = new PublicKey(dep.tokens.SOL.mint);
else {
  sol = await createMint(conn, relayer, relayer.publicKey, null, 9);
  console.log(`test SOL token ${sol.toBase58()}`);
}
const [pool] = PublicKey.findProgramAddressSync([Buffer.from("pool"), usdc.toBuffer(), sol.toBuffer()], dex.programId);
if (!(await conn.getAccountInfo(pool))) {
  // 150 USDC a SOL: 1,000 raw SOL units (9 decimals) for every 150 raw USDC units (6 decimals)
  await dex.methods.initPool(new BN(1000), new BN(150)).accounts({ admin: relayer.publicKey, mintA: usdc, mintB: sol } as any).rpc();
  console.log(`pool ${pool.toBase58()} at 150 USDC a SOL`);
}
const pUsdc = await getOrCreateAssociatedTokenAccount(conn, relayer, usdc, pool, true);
const pSol = await getOrCreateAssociatedTokenAccount(conn, relayer, sol, pool, true);
if (pSol.amount < 10_000n * 10n ** 9n) await mintTo(conn, relayer, sol, pSol.address, relayer, 100_000n * 10n ** 9n);
if (pUsdc.amount < 1_000_000n * 10n ** 6n) await mintTo(conn, relayer, usdc, pUsdc.address, relayer, 10_000_000n * 10n ** 6n);

dep.tokens.SOL = { symbol: "SOL", name: "SOL (test token)", mint: sol.toBase58(), decimals: 9 };
dep.dex = { kind: "testdex", program: dex.programId.toBase58(), pools: [{ mintA: usdc.toBase58(), mintB: sol.toBase58(), pool: pool.toBase58() }] };
writeFileSync(depPath, JSON.stringify(dep, null, 2));
console.log(`liquidity: ${(await conn.getTokenAccountBalance(pSol.address)).value.uiAmountString} SOL, ${(await conn.getTokenAccountBalance(pUsdc.address)).value.uiAmountString} USDC · saved ${depPath}`);
