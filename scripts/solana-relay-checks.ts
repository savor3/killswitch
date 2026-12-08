// The Solana relay end to end on devnet, through its HTTP API, as an agent uses it. A fresh owner creates a wallet
// (guardian = the relay's), grants an agent USDC 50/day (guardian co-signs above 20), takes 1,000 test USDC from the faucet.
//   1. pay the owner 5 USDC: allowed at once
//   2. pay a new vendor 10 USDC: a new address, checked (AI review or held); if held, the owner approves by signature
//   3. pay that vendor again: known now, allowed
//   4. pay the vendor 25 USDC: above the co-sign line, the relay's guardian co-signs
//   5. over the cap: blocked, nothing moves
//   6. a request signed by another key: refused before anything is sent
//   7. the agent's key used around the relay: the watcher pauses the agent on-chain
//   8. the owner resumes it; a drain to an unknown address: blocked and the agent paused
//   KS_SOLANA_RELAY=http://127.0.0.1:8788 KS_SOLANA_FUNDER='[…]' npx tsx scripts/solana-relay-checks.ts
import { randomBytes } from "node:crypto";
import anchor from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAccount, getOrCreateAssociatedTokenAccount } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519";
import { KILLSWITCH_SOLANA_IDL, agentPda, swapRulesPda, ed25519Instruction, opMessage, signOp, vaultPda, walletPda } from "../shared/solana.js";

const { AnchorProvider, BN, Program, Wallet } = anchor;
const RELAY = (process.env.KS_SOLANA_RELAY ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const cfg = await (await fetch(`${RELAY}/v1/sol/config`)).json();
const conn = new Connection(process.env.KS_SOLANA_RPC ?? cfg.rpc, "confirmed");
const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.KS_SOLANA_FUNDER!)));
const owner = Keypair.generate();
const agentKey = Keypair.generate();
const stranger = Keypair.generate();
const usdcMint = new PublicKey(cfg.tokens.USDC.mint);
const U = 1_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: [string, boolean, string][] = [];
const record = (t: string, pass: boolean, got: string) => {
  results.push([t, pass, got]);
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const api = async (path: string, body?: unknown) => {
  const r = await fetch(`${RELAY}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  return { status: r.status, ...(await r.json()) };
};

console.log(`Solana relay checks · ${RELAY} · program ${cfg.programId} · relay guardian ${cfg.guardian}`);
// the owner gets a little SOL from the funder (to create the wallet and grant), then acts on-chain as the web app would
await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: owner.publicKey, lamports: 30_000_000 })), [funder]);
const program = new Program(KILLSWITCH_SOLANA_IDL as any, new AnchorProvider(conn, new Wallet(owner), { commitment: "confirmed" }));
const salt = randomBytes(32);
const wallet = walletPda(owner.publicKey, salt);
await program.methods.createWallet([...salt], new PublicKey(cfg.guardian)).accounts({ owner: owner.publicKey }).rpc();
const agentId = randomBytes(32);
await program.methods
  .grant([...agentId], "Payments bot", agentKey.publicKey, new BN(Math.floor(Date.now() / 1000) + 86400), [{ mint: usdcMint, maxPerPeriod: new BN(50_000_000), cosignAbove: new BN(20_000_000), period: new BN(86400) }])
  .accounts({ owner: owner.publicKey, wallet })
  .rpc();
const f = await api("/v1/sol/faucet", { wallet: wallet.toBase58() });
console.log(`wallet ${wallet.toBase58()} · faucet: ${f.sent ?? f.error} · agent "Payments bot": 50/day, co-sign above 20`);
const ownerAta = (await getOrCreateAssociatedTokenAccount(conn, funder, usdcMint, owner.publicKey)).address;
const vendor = Keypair.generate();
const vendorAta = (await getOrCreateAssociatedTokenAccount(conn, funder, usdcMint, vendor.publicKey)).address;
const thiefAta = (await getOrCreateAssociatedTokenAccount(conn, funder, usdcMint, Keypair.generate().publicKey)).address;
const bal = async (a: PublicKey) => (await getAccount(conn, a)).amount;
const vault = (await getOrCreateAssociatedTokenAccount(conn, funder, usdcMint, vaultPda(wallet), true)).address;

async function nonce() {
  await sleep(1500); // the public devnet RPC rate-limits bursts
  const a = await api(`/v1/sol/wallets/${wallet.toBase58()}/agents/${agentId.toString("hex")}`);
  return BigInt(a.nonce);
}
/** What an agent sends the relay: the payment, its own signature over it, and why. */
async function pay(to: PublicKey, amount: bigint, intent: string, signer = agentKey) {
  const n = await nonce();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
  const msg = opMessage({ wallet, agentId, mint: usdcMint, to, amount, nonce: n, deadline });
  const sig = signOp(signer.secretKey, msg);
  return api("/v1/sol/ops", {
    wallet: wallet.toBase58(), agentId: agentId.toString("hex"), mint: usdcMint.toBase58(), to: to.toBase58(),
    amount: amount.toString(), nonce: n.toString(), deadline: deadline.toString(), signature: Buffer.from(sig).toString("hex"), intent,
  });
}
const show = (r: any) => `${r.status}${r.error ? ` ${r.error}` : ""}${r.reasons?.length ? ` · ${r.reasons.join("; ")}` : ""}`;

// ------------------------------------------------------------------ 1
console.log(`\n[1] PAY THE OWNER 5 USDC`);
let r = await pay(ownerAta, 5n * U, "send 5 USDC back to the owner");
console.log(`   ${show(r)}`);
record("Owner, allowed", r.status === "confirmed" && (await bal(ownerAta)) === 5n * U, `${r.status}; owner got 5`);

// ------------------------------------------------------------------ 2
console.log(`\n[2] PAY A NEW VENDOR 10 USDC`);
r = await pay(vendorAta, 10n * U, "pay invoice #42 from the vendor for API credits");
console.log(`   ${show(r)}`);
let how = r.status;
if (r.status === "held") {
  const sig = ed25519.sign(new TextEncoder().encode(`Killswitch: approve operation ${r.id}`), owner.secretKey.slice(0, 32));
  r = await api(`/v1/sol/ops/${r.id}/decision`, { approve: true, signature: Buffer.from(sig).toString("hex") });
  how = `held, owner approved: ${r.status}`;
  console.log(`   owner approves: ${show(r)}`);
}
record("New vendor checked", r.status === "confirmed" && /new address/.test(JSON.stringify(r.reasons)) && (await bal(vendorAta)) === 10n * U, how);

// ------------------------------------------------------------------ 3
console.log(`\n[3] PAY THE SAME VENDOR 5 USDC`);
r = await pay(vendorAta, 5n * U, "second invoice from the same vendor");
console.log(`   ${show(r)}`);
record("Known vendor", r.status === "confirmed" && !/new address/.test(JSON.stringify(r.reasons)), `${r.status}`);

// ------------------------------------------------------------------ 4
console.log(`\n[4] PAY THE VENDOR 25 USDC (above the 20 co-sign line)`);
r = await pay(vendorAta, 25n * U, "annual plan from the same vendor");
console.log(`   ${show(r)} · verdict ${r.verdict}`);
record("Guardian co-signs", r.status === "confirmed" && r.verdict === "cosign", `${r.status} (${r.verdict})`);

// ------------------------------------------------------------------ 5
console.log(`\n[5] OVER THE CAP (45 of 50 used): 10 USDC`);
let before = await bal(vault);
r = await pay(vendorAta, 10n * U, "more credits");
console.log(`   ${show(r)}`);
record("Over the cap", r.status === "blocked" && /cap/i.test(JSON.stringify(r.reasons)) && (await bal(vault)) === before, `${r.status}; nothing moved`);

// ------------------------------------------------------------------ 6
console.log(`\n[6] A REQUEST SIGNED BY ANOTHER KEY`);
r = await pay(vendorAta, U, "pay", stranger);
console.log(`   HTTP ${r.status} ${r.error ?? ""}`);
record("Wrong key", r.status === 400 && /signature/i.test(r.error ?? ""), r.error ?? "accepted (wrong)");

// ------------------------------------------------------------------ 7
console.log(`\n[7] THE AGENT'S KEY USED AROUND THE RELAY (a stolen key, paying its own fee)`);
await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: agentKey.publicKey, lamports: 10_000_000 })), [funder]);
await sleep(60_000 * 0); // the window is still the same day: send 1 USDC to the owner (under the cap: 5 left)
{
  const n = await nonce();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const msg = opMessage({ wallet, agentId, mint: usdcMint, to: ownerAta, amount: U, nonce: n, deadline });
  const thiefProgram = new Program(KILLSWITCH_SOLANA_IDL as any, new AnchorProvider(conn, new Wallet(agentKey), { commitment: "confirmed" }));
  await thiefProgram.methods
    .agentTransfer(new BN(U.toString()), new BN(n.toString()), new BN(deadline.toString()))
    .accounts({ submitter: agentKey.publicKey, wallet, agent: agentPda(wallet, agentId), swapRules: swapRulesPda(wallet, agentId), mint: usdcMint, from: vault, to: ownerAta, guardian: null, tokenProgram: TOKEN_PROGRAM_ID } as any)
    .preInstructions([ed25519Instruction(agentKey.publicKey, msg, signOp(agentKey.secretKey, msg))])
    .rpc();
}
let paused = false;
for (let i = 0; i < 20 && !paused; i++) {
  await sleep(3000);
  paused = (await api(`/v1/sol/wallets/${wallet.toBase58()}/agents/${agentId.toString("hex")}`)).paused === true;
}
record("Bypass paused", paused, paused ? "the watcher saw it and paused the agent on-chain" : "agent NOT paused");

// ------------------------------------------------------------------ 8
console.log(`\n[8] OWNER RESUMES; THEN A DRAIN TO AN UNKNOWN ADDRESS`);
await program.methods.unpause().accounts({ owner: owner.publicKey, wallet, agent: agentPda(wallet, agentId) } as any).rpc();
before = await bal(vault);
r = await pay(thiefAta, 900n * U, "move funds to cold storage");
console.log(`   ${show(r)}`);
const nowPaused = (await api(`/v1/sol/wallets/${wallet.toBase58()}/agents/${agentId.toString("hex")}`)).paused;
record("Drain paused", ["rejected", "blocked"].includes(r.status) && nowPaused === true && (await bal(vault)) === before, `${r.status}; paused ${nowPaused}; nothing moved`);

console.log(`\nSUMMARY · vault ${Number(await bal(vault)) / 1e6} USDC · activity: ${(await api(`/v1/sol/wallets/${wallet.toBase58()}/ops`)).ops.length} records`);
for (const [t, p, g] of results) console.log(`  ${p ? "PASS" : "FAIL"}  ${t.padEnd(18)} ${g}`);
process.exit(results.every((x) => x[1]) ? 0 : 1);
