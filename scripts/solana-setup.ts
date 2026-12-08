// One-time Solana testnet setup for the relay: a test USDC token whose mint authority is the relayer (so the relay's
// faucet can hand it out), written to the deployment file the relay reads (KS_SOLANA_DEPLOYMENT).
//   KS_SOLANA_RELAYER_KEY='[…]' KS_OUT=deployments/solana-devnet.json npx tsx scripts/solana-setup.ts
import { writeFileSync } from "node:fs";
import { Connection, Keypair } from "@solana/web3.js";
import { createMint } from "@solana/spl-token";
import { KILLSWITCH_PROGRAM_ID } from "../shared/solana.js";

const rpc = process.env.KS_SOLANA_RPC ?? "https://api.devnet.solana.com";
const conn = new Connection(rpc, "confirmed");
const relayer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.KS_SOLANA_RELAYER_KEY!)));
const usdc = await createMint(conn, relayer, relayer.publicKey, null, 6);
const dep = {
  cluster: "devnet",
  rpc,
  programId: KILLSWITCH_PROGRAM_ID.toBase58(),
  tokens: { USDC: { symbol: "USDC", mint: usdc.toBase58(), decimals: 6, faucet: true } },
};
writeFileSync(process.env.KS_OUT ?? "deployments/solana-devnet.json", JSON.stringify(dep, null, 2));
console.log(`test USDC ${usdc.toBase58()} (mint authority: relayer ${relayer.publicKey.toBase58()}) · saved ${process.env.KS_OUT}`);
