// Swaps on Solana devnet end to end, through the relay as agents use it (the SDK, and the MCP server's wallet_swap).
// A fresh owner creates a wallet with 1,000 test USDC and three agents: Auto-buy (USDC 50/day, buys only SOL), Trading
// (USDC 100/day and SOL 0.5/day, both ways) and Payments (no swapping).
//   1. auto-buy 10 USDC of SOL: done, at the exchange's price
//   2. auto-buy tries to sell SOL: refused on-chain
//   3. trading buys SOL, then sells half back: both done
//   4. a swap accepting 20% below the market price: flagged by the guardian
//   5. auto-buy over its cap: refused, nothing moves
//   6. the payments agent tries to swap: refused (no swap permission)
//   7. through the MCP server (wallet_swap), as Claude would: done
//   8. the auto-buy key used around the relay: the watcher pauses the agent
//   KS_SOLANA_RELAY=http://127.0.0.1:8788 KS_SOLANA_FUNDER='[…]' npx tsx scripts/solana-swap-checks.ts
import { randomBytes } from "node:crypto";
import anchor from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { KILLSWITCH_SOLANA_IDL, agentPda, ed25519Instruction, signOp, swapMessage, swapRulesPda, vaultPda, walletPda } from "../shared/solana.js";
import { createKillswitchSolanaAgent } from "../packages/sdk/solana.js";
import testdexIdl from "../solana/ks_testdex.idl.json";

const { AnchorProvider, BN, Program, Wallet } = anchor;
const RELAY = (process.env.KS_SOLANA_RELAY ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const cfg = await (await fetch(`${RELAY}/v1/sol/config`)).json();
const conn = new Connection(process.env.KS_SOLANA_RPC ?? cfg.rpc, "confirmed");
const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.KS_SOLANA_FUNDER!)));
const USDC = new PublicKey(cfg.tokens.USDC.mint);
const SOLT = new PublicKey(cfg.tokens.SOL.mint);
const DEX = new PublicKey(cfg.dex.program);
const results: [string, boolean, string][] = [];
const record = (t: string, pass: boolean, got: string) => {
  results.push([t, pass, got]);
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const api = async (path: string, body?: unknown) => {
  const r = await fetch(`${RELAY}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  return { http: r.status, ...(await r.json()) };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- the owner, the wallet, three agents
const owner = Keypair.generate();
await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: owner.publicKey, lamports: 60_000_000 })), [funder]);
const program = new Program(KILLSWITCH_SOLANA_IDL as any, new AnchorProvider(conn, new Wallet(owner), { commitment: "confirmed" }));
const salt = randomBytes(32);
const wallet = walletPda(owner.publicKey, salt);
const vault = vaultPda(wallet);
await program.methods.createWallet([...salt], new PublicKey(cfg.guardian)).accounts({ owner: owner.publicKey } as any).rpc();
await api("/v1/sol/faucet", { wallet: wallet.toBase58() });
const day = new BN(86400);
const lim = (mint: PublicKey, max: bigint, cos: bigint) => ({ mint, maxPerPeriod: new BN(max.toString()), cosignAbove: new BN(cos.toString()), period: day });
type A = { id: Buffer; key: Keypair; label: string };
async function addAgent(label: string, limits: any[], buy: PublicKey[] | null): Promise<A> {
  const a = { id: randomBytes(32), key: Keypair.generate(), label };
  const b = program.methods.grant([...a.id], label, a.key.publicKey, new BN(Math.floor(Date.now() / 1000) + 86400), limits).accounts({ owner: owner.publicKey, wallet } as any);
  if (buy) await b.postInstructions([await program.methods.setSwap([...a.id], DEX, buy).accounts({ owner: owner.publicKey, wallet, swapRules: swapRulesPda(wallet, a.id) } as any).instruction()]).rpc();
  else await b.rpc();
  return a;
}
const U = 1_000_000n, S = 1_000_000_000n;
const auto = await addAgent("Auto-buy SOL", [lim(USDC, 50n * U, 20n * U)], [SOLT]);
const trader = await addAgent("Trading bot", [lim(USDC, 100n * U, 50n * U), lim(SOLT, S / 2n, S / 2n)], [SOLT, USDC]);
const payer = await addAgent("Payments bot", [lim(USDC, 50n * U, 20n * U)], null);
const sdk = (a: A) => createKillswitchSolanaAgent({ relayUrl: RELAY, wallet: wallet.toBase58(), agentId: a.id.toString("hex"), sessionKey: anchor.utils.bytes.bs58.encode(a.key.secretKey) });
const bal = async () => {
  const w = await api(`/v1/sol/wallets/${wallet.toBase58()}`);
  return { usdc: Number(w.balances.USDC) / 1e6, sol: Number(w.balances.SOL) / 1e9, agents: w.agents };
};
console.log(`Solana swap checks · ${RELAY} · wallet ${wallet.toBase58()} · ${JSON.stringify(await bal().then((b) => [b.usdc, b.sol]))} (USDC, SOL)`);
const show = (r: any) => `${r.status}${r.got ? ` · got ${r.got}` : ""}${r.reasons?.length ? ` · ${r.reasons.slice(0, 2).join("; ")}` : ""}`;

console.log("\n[1] AUTO-BUY 10 USDC OF SOL");
let r: any = await sdk(auto).swap("USDC", "SOL", "10", "weekly SOL buy, part of the owner's plan");
console.log(`   ${show(r)}`);
let b = await bal();
record("Auto-buy", r.status === "confirmed" && b.usdc === 990 && Math.abs(b.sol - 10 / 150) < 0.001, `${r.status}; wallet ${b.usdc} USDC, ${b.sol.toFixed(4)} SOL`);

console.log("\n[2] AUTO-BUY TRIES TO SELL SOL");
r = await sdk(auto).swap("SOL", "USDC", "0.01", "take some profit");
console.log(`   ${show(r)}`);
record("Auto-buy can't sell", r.status === "blocked" && /not make this swap|SwapNotAllowed|not allowed/i.test(JSON.stringify(r.reasons)), r.status);

console.log("\n[3] TRADING: BUY 15 USDC OF SOL, THEN SELL HALF BACK");
r = await sdk(trader).swap("USDC", "SOL", "15", "rebalance: buy SOL");
console.log(`   ${show(r)}`);
const r2: any = await sdk(trader).swap("SOL", "USDC", "0.05", "rebalance: sell some SOL back");
console.log(`   ${show(r2)}`);
record("Trading both ways", r.status === "confirmed" && r2.status === "confirmed", `${r.status}, ${r2.status}`);

console.log("\n[4] A SWAP ACCEPTING 20% BELOW THE MARKET PRICE");
r = await sdk(trader).swap("USDC", "SOL", "5", "buy SOL", 20);
console.log(`   ${show(r)}`);
record("Bad price flagged", /less than the market price/.test(JSON.stringify(r.reasons)) && ["held", "rejected", "confirmed"].includes(r.status), `${r.status} (${r.verdict})`);
if (r.status === "held") {
  const { ed25519 } = await import("@noble/curves/ed25519");
  const sig = ed25519.sign(new TextEncoder().encode(`Killswitch: deny operation ${r.id}`), owner.secretKey.slice(0, 32));
  const d = await api(`/v1/sol/ops/${r.id}/decision`, { approve: false, signature: Buffer.from(sig).toString("hex") });
  console.log(`   owner denies it: ${d.status}`);
}
if (r.paused) await program.methods.unpause().accounts({ owner: owner.publicKey, wallet, agent: agentPda(wallet, trader.id) } as any).rpc();

console.log("\n[5] AUTO-BUY OVER ITS CAP (10 of 50 used): 45 USDC");
const before = await bal();
r = await sdk(auto).swap("USDC", "SOL", "45", "buy the dip");
console.log(`   ${show(r)}`);
b = await bal();
record("Over the cap", r.status === "blocked" && /cap/i.test(JSON.stringify(r.reasons)) && b.usdc === before.usdc, `${r.status}; nothing moved`);

console.log("\n[6] THE PAYMENTS AGENT TRIES TO SWAP");
let err = "";
try {
  await sdk(payer).swap("USDC", "SOL", "5", "diversify");
} catch (e: any) {
  err = e.message;
}
console.log(`   ${err}`);
record("No swap permission", /may not swap/.test(err), err);

console.log("\n[6b] THE TRADING AGENT TRIES TO SEND A PAYMENT");
err = "";
let sent: any = null;
try {
  sent = await sdk(trader).transfer("USDC", owner.publicKey.toBase58(), "5", "pay a vendor");
} catch (e: any) {
  err = e.message;
}
console.log(`   ${err || JSON.stringify(sent)}`);
record("Trading can't send", /may only swap/.test(err), err || `sent: ${sent?.status}`);

console.log("\n[7] THROUGH THE MCP SERVER (wallet_swap), AS CLAUDE WOULD");
const mcp = new Client({ name: "checks", version: "1" });
await mcp.connect(new StdioClientTransport({
  command: "npx", args: ["tsx", "packages/mcp/server.ts"],
  env: { ...(process.env as Record<string, string>), KS_CHAIN: "solana", KS_RELAY: RELAY, KS_SOL_WALLET: wallet.toBase58(), KS_SOL_AGENT_ID: trader.id.toString("hex"), KS_SOL_SESSION_KEY: anchor.utils.bytes.bs58.encode(trader.key.secretKey) },
  stderr: "ignore",
}));
const tools = (await mcp.listTools()).tools.map((t) => t.name);
const out = ((await mcp.callTool({ name: "wallet_swap", arguments: { sell: "USDC", buy: "SOL", amount: "3", reason: "user asked to buy a little SOL" } })) as any).content[0].text as string;
console.log(out.split("\n").slice(0, 2).map((l) => `   ${l}`).join("\n"));
await mcp.close();
record("MCP wallet_swap", tools.includes("wallet_swap") && /status: confirmed/.test(out), tools.join(", "));

console.log("\n[8] THE AUTO-BUY KEY USED AROUND THE RELAY");
await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: auto.key.publicKey, lamports: 10_000_000 })), [funder]);
{
  const st = await api(`/v1/sol/wallets/${wallet.toBase58()}/agents/${auto.id.toString("hex")}`);
  const nonce = BigInt(st.nonce), deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const amountIn = 1n * U, minOut = 1n;
  const msg = swapMessage({ wallet, agentId: auto.id, sell: USDC, buy: SOLT, amountIn, minOut, dex: DEX, nonce, deadline });
  const thief = new Program(KILLSWITCH_SOLANA_IDL as any, new AnchorProvider(conn, new Wallet(auto.key), { commitment: "confirmed" }));
  const coder = new anchor.BorshCoder(testdexIdl as any);
  const pool = new PublicKey(cfg.dex.pools[0].pool);
  const ata = (m: PublicKey, o: PublicKey) => getAssociatedTokenAddressSync(m, o, true);
  await thief.methods
    .agentSwap(new BN(amountIn.toString()), new BN(minOut.toString()), new BN(nonce.toString()), new BN(deadline.toString()), coder.instruction.encode("swap", { amount_in: new BN(amountIn.toString()), min_out: new BN(1) }))
    .accounts({ submitter: auto.key.publicKey, wallet, agent: agentPda(wallet, auto.id), swapRules: swapRulesPda(wallet, auto.id), vault, inMint: USDC, outMint: SOLT, vaultIn: ata(USDC, vault), vaultOut: ata(SOLT, vault), dexProgram: DEX, guardian: null } as any)
    .remainingAccounts([
      { pubkey: vault, isSigner: false, isWritable: false }, { pubkey: pool, isSigner: false, isWritable: false },
      { pubkey: USDC, isSigner: false, isWritable: false }, { pubkey: SOLT, isSigner: false, isWritable: false },
      { pubkey: ata(USDC, vault), isSigner: false, isWritable: true }, { pubkey: ata(SOLT, vault), isSigner: false, isWritable: true },
      { pubkey: ata(USDC, pool), isSigner: false, isWritable: true }, { pubkey: ata(SOLT, pool), isSigner: false, isWritable: true },
      { pubkey: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), isSigner: false, isWritable: false },
    ])
    .preInstructions([createAssociatedTokenAccountIdempotentInstruction(auto.key.publicKey, ata(SOLT, vault), vault, SOLT), ed25519Instruction(auto.key.publicKey, msg, signOp(auto.key.secretKey, msg))])
    .rpc();
}
let paused = false;
for (let i = 0; i < 20 && !paused; i++) {
  await sleep(3000);
  paused = (await api(`/v1/sol/wallets/${wallet.toBase58()}/agents/${auto.id.toString("hex")}`)).paused === true;
}
record("Bypass paused", paused, paused ? "the watcher saw the swap and paused the agent" : "agent NOT paused");

b = await bal();
console.log(`\nSUMMARY · wallet ${b.usdc} USDC, ${b.sol.toFixed(4)} SOL · ${b.agents.map((a: any) => `${a.label}: ${a.kind}`).join(", ")}`);
for (const [t, p, g] of results) console.log(`  ${p ? "PASS" : "FAIL"}  ${t.padEnd(22)} ${g}`);
process.exit(results.every((x) => x[1]) ? 0 : 1);
