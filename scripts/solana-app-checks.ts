// The Solana app's and an MCP agent's paths, end to end on devnet through the relay (no direct RPC, like the browser):
// the owner (a keypair standing in for Phantom) gets test SOL, creates a wallet and adds an agent with transactions
// sent by /v1/sol/tx, takes test USDC; the agent, through the real MCP server (KS_CHAIN=solana), checks its wallet and
// pays a brand-new address; the owner pauses it (the agent is refused), then withdraws to their own wallet.
//   KS_SOLANA_RELAY=http://127.0.0.1:8788 npx tsx scripts/solana-app-checks.ts
import { randomBytes } from "node:crypto";
import anchor from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { KILLSWITCH_SOLANA_IDL, vaultPda, walletPda } from "../shared/solana.js";

const { AnchorProvider, BN, Program, Wallet } = anchor;
const RELAY = (process.env.KS_SOLANA_RELAY ?? "http://127.0.0.1:8787").replace(/\/$/, "");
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

const cfg = await api("/v1/sol/config");
const usdc = Object.values(cfg.tokens as Record<string, any>)[0];
const mint = new PublicKey(usdc.mint);
const owner = Keypair.generate();
const program = new Program(KILLSWITCH_SOLANA_IDL as any, new AnchorProvider(new Connection(cfg.rpc), new Wallet(owner), {}));
/** what the app does: a recent blockhash from the relay, "Phantom" signs, the relay sends */
async function send(ixs: TransactionInstruction[]) {
  const bh = await api("/v1/sol/blockhash");
  const tx = new Transaction({ feePayer: owner.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...ixs);
  tx.sign(owner);
  return api("/v1/sol/tx", { tx: tx.serialize().toString("base64"), lastValidBlockHeight: bh.lastValidBlockHeight });
}
console.log(`Solana app + MCP checks · ${RELAY} · owner ${owner.publicKey.toBase58()}`);

console.log("\n[1] TEST SOL FOR A NEW OWNER");
let r = await api("/v1/sol/gas", { address: owner.publicKey.toBase58() });
record("Gas drip", r.sent === true, r.sent ? `${r.sol} SOL sent` : r.error ?? r.reason);

console.log("\n[2] CREATE A WALLET (signed by the owner, sent by the relay)");
const salt = randomBytes(32);
const wallet = walletPda(owner.publicKey, salt);
r = await send([await program.methods.createWallet([...salt], new PublicKey(cfg.guardian)).accounts({ owner: owner.publicKey } as any).instruction()]);
const listed = await api(`/v1/sol/wallets?owner=${owner.publicKey.toBase58()}`);
record("Create wallet", !!r.tx && listed.wallets?.includes(wallet.toBase58()), r.tx ? `wallet ${wallet.toBase58()}` : r.error);

console.log("\n[3] A TRANSACTION THAT ISN'T KILLSWITCH'S IS REFUSED");
{
  const bh = await api("/v1/sol/blockhash");
  const { SystemProgram } = await import("@solana/web3.js");
  const tx = new Transaction({ feePayer: owner.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight })
    .add(SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1000 }));
  tx.sign(owner);
  r = await api("/v1/sol/tx", { tx: tx.serialize().toString("base64") });
  record("Not forwarded", r.http === 400, r.error ?? "forwarded (wrong)");
}

console.log("\n[4] TEST USDC, THEN ADD AN AGENT: 50/day, co-sign above 20");
r = await api("/v1/sol/faucet", { wallet: wallet.toBase58() });
const agentKey = Keypair.generate();
const agentId = randomBytes(32);
r = await send([
  await program.methods
    .grant([...agentId], "Claude on Solana", agentKey.publicKey, new BN(Math.floor(Date.now() / 1000) + 86400), [
      { mint, maxPerPeriod: new BN(50_000_000), cosignAbove: new BN(20_000_000), period: new BN(86400) },
    ])
    .accounts({ owner: owner.publicKey, wallet } as any)
    .instruction(),
]);
const w0 = await api(`/v1/sol/wallets/${wallet.toBase58()}`);
record("Add agent", !!r.tx && w0.agents?.length === 1 && w0.balances?.USDC === "1000000000", r.tx ? `agent added · vault ${Number(w0.balances.USDC) / 1e6} USDC` : r.error);

console.log("\n[5] THE AGENT THROUGH THE MCP SERVER (KS_CHAIN=solana)");
const mcp = new Client({ name: "checks", version: "1" });
await mcp.connect(new StdioClientTransport({
  command: "npx", args: ["tsx", "packages/mcp/server.ts"],
  env: { ...(process.env as Record<string, string>), KS_CHAIN: "solana", KS_RELAY: RELAY, KS_SOL_WALLET: wallet.toBase58(), KS_SOL_AGENT_ID: agentId.toString("hex"), KS_SOL_SESSION_KEY: anchor.utils.bytes.bs58.encode(agentKey.secretKey) },
  stderr: "ignore",
}));
const tools = (await mcp.listTools()).tools.map((t) => t.name);
const status = ((await mcp.callTool({ name: "wallet_status", arguments: {} })) as any).content[0].text as string;
console.log(status.split("\n").slice(0, 8).map((l) => `   ${l}`).join("\n"));
record("MCP status", tools.includes("wallet_send") && /"active": true/.test(status) && /1000/.test(status), `tools: ${tools.join(", ")}`);

// a person who has never held this token: the relay creates their token account, then the guardian checks it
const person = Keypair.generate().publicKey;
let out = ((await mcp.callTool({ name: "wallet_send", arguments: { token: "USDC", to: person.toBase58(), amount: "3", reason: "pay the freelancer's invoice #7 for the logo" } })) as any).content[0].text as string;
console.log(out.split("\n").map((l) => `   ${l}`).join("\n"));
let opId = "";
if (/status: held/.test(out)) {
  const ops = await api(`/v1/sol/wallets/${wallet.toBase58()}/ops`);
  opId = ops.ops.find((o: any) => o.status === "held")?.id;
  const { ed25519 } = await import("@noble/curves/ed25519");
  const sig = ed25519.sign(new TextEncoder().encode(`Killswitch: approve operation ${opId}`), owner.secretKey.slice(0, 32));
  const d = await api(`/v1/sol/ops/${opId}/decision`, { approve: true, signature: Buffer.from(sig).toString("hex") });
  console.log(`   owner approves (as in the app): ${d.status}`);
  out = `status: ${d.status}`;
}
await sleep(1500);
const personBal = await api(`/v1/sol/wallets/${wallet.toBase58()}`);
record("MCP pays a new address", /status: confirmed/.test(out) && personBal.balances.USDC === "997000000", `${out.split("\n")[0]} · vault now ${Number(personBal.balances.USDC) / 1e6}`);

console.log("\n[6] OWNER PAUSES THE AGENT; THE AGENT IS REFUSED");
const agentAddr = new PublicKey(w0.agents[0].address);
r = await send([await program.methods.pause().accounts({ signer: owner.publicKey, wallet, agent: agentAddr } as any).instruction()]);
out = ((await mcp.callTool({ name: "wallet_send", arguments: { token: "USDC", to: person.toBase58(), amount: "1", reason: "second invoice" } })) as any).content[0].text as string;
console.log(`   ${out.split("\n").slice(0, 3).join(" | ")}`);
record("Paused agent refused", !!r.tx && /blocked|rejected|paused/i.test(out) && !/confirmed/.test(out), out.split("\n")[0]);
await mcp.close();

console.log("\n[7] OWNER WITHDRAWS 100 USDC TO THEIR OWN WALLET");
const to = getAssociatedTokenAddressSync(mint, owner.publicKey);
r = await send([
  createAssociatedTokenAccountIdempotentInstruction(owner.publicKey, to, owner.publicKey, mint),
  await program.methods
    .ownerWithdraw(new BN(100_000_000))
    .accounts({ owner: owner.publicKey, wallet, vault: vaultPda(wallet), mint, from: getAssociatedTokenAddressSync(mint, vaultPda(wallet), true), to, tokenProgram: TOKEN_PROGRAM_ID } as any)
    .instruction(),
]);
const w1 = await api(`/v1/sol/wallets/${wallet.toBase58()}`);
record("Withdraw", !!r.tx && w1.balances.USDC === "897000000", r.tx ? `vault ${Number(w1.balances.USDC) / 1e6} USDC` : r.error);

console.log("\nSUMMARY");
for (const [t, p, g] of results) console.log(`  ${p ? "PASS" : "FAIL"}  ${t.padEnd(24)} ${g}`);
process.exit(results.every((x) => x[1]) ? 0 : 1);
