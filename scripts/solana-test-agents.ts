// Devnet test fixture: a fresh owner and protected wallet with 1,000 test USDC, a Trading agent (USDC 50/day, SOL
// 0.5/day, swaps both ways) and a Payments agent (USDC 50/day). Prints their settings as JSON (test keys, devnet only)
// for integration tests (AgentKit, ElizaOS…). The owner's SOL comes from KS_SOLANA_FUNDER.
//   KS_SOLANA_RELAY=… KS_SOLANA_FUNDER='[…]' npx tsx scripts/solana-test-agents.ts > agents.json
import { randomBytes } from "node:crypto";
import anchor from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { KILLSWITCH_SOLANA_IDL, swapRulesPda, walletPda } from "../shared/solana.js";

const { AnchorProvider, BN, Program, Wallet } = anchor;
const RELAY = (process.env.KS_SOLANA_RELAY ?? "https://usekillswitch.xyz").replace(/\/$/, "");
const cfg = await (await fetch(`${RELAY}/v1/sol/config`)).json();
const conn = new Connection(process.env.KS_SOLANA_RPC ?? cfg.rpc, "confirmed");
const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.KS_SOLANA_FUNDER!)));
const owner = Keypair.generate();
await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: owner.publicKey, lamports: 50_000_000 })), [funder]);
const program = new Program(KILLSWITCH_SOLANA_IDL as any, new AnchorProvider(conn, new Wallet(owner), { commitment: "confirmed" }));
const salt = randomBytes(32);
const wallet = walletPda(owner.publicKey, salt);
await program.methods.createWallet([...salt], new PublicKey(cfg.guardian)).accounts({ owner: owner.publicKey } as any).rpc();
await fetch(`${RELAY}/v1/sol/faucet`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: wallet.toBase58() }) });
const USDC = new PublicKey(cfg.tokens.USDC.mint);
const SOLT = new PublicKey(cfg.tokens.SOL.mint);
const lim = (mint: PublicKey, max: bigint) => ({ mint, maxPerPeriod: new BN(max.toString()), cosignAbove: new BN(max.toString()), period: new BN(86400) });
async function agent(label: string, limits: any[], buy: PublicKey[] | null) {
  const id = randomBytes(32), key = Keypair.generate();
  const b = program.methods.grant([...id], label, key.publicKey, new BN(Math.floor(Date.now() / 1000) + 86400), limits).accounts({ owner: owner.publicKey, wallet } as any);
  if (buy) await b.postInstructions([await program.methods.setSwap([...id], new PublicKey(cfg.dex.program), buy).accounts({ owner: owner.publicKey, wallet, swapRules: swapRulesPda(wallet, id) } as any).instruction()]).rpc();
  else await b.rpc();
  return { KS_RELAY: RELAY, KS_SOL_WALLET: wallet.toBase58(), KS_SOL_AGENT_ID: id.toString("hex"), KS_SOL_SESSION_KEY: anchor.utils.bytes.bs58.encode(key.secretKey) };
}
const trader = await agent("Trading bot", [lim(USDC, 50_000_000n), lim(SOLT, 500_000_000n)], [SOLT, USDC]);
const payer = await agent("Payments bot", [lim(USDC, 50_000_000n)], null);
// KS_PRINT_OWNER_KEY=1 adds this fixture's (throwaway, devnet) owner key, for tests that pause an agent as the owner
const ownerKey = process.env.KS_PRINT_OWNER_KEY ? { ownerKey: anchor.utils.bytes.bs58.encode(owner.secretKey) } : {};
console.log(JSON.stringify({ owner: owner.publicKey.toBase58(), wallet: wallet.toBase58(), trader, payer, ...ownerKey }));
