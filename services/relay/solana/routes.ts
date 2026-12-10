// The Solana part of the relay, under /v1/sol: config, wallets and agents, agents' payments through the guardian, the
// owner's decision on held payments, a testnet faucet, and a watcher that pauses an agent whose key was used around
// the relay. Mounted only when KS_SOLANA_DEPLOYMENT is set.
import type { Hono } from "hono";
import anchor from "@anchor-lang/core";
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ClientError } from "../guardian.js";
import * as sol from "./chain.js";
import * as guard from "./guardian.js";
import * as store from "./store.js";
import { keystoreReady } from "../keystore.js";
import { mountSolanaRemote } from "./remote.js";
import { mountStaking, stakingProgram } from "./staking.js";
import { mountCases } from "./cases.js";

const send = (c: any, v: unknown, status = 200) =>
  c.body(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x instanceof PublicKey ? x.toBase58() : x)), status, { "content-type": "application/json" });
const key = (v: string, what = "address") => {
  const p = sol.pk(v);
  if (!p) throw new ClientError(`${what} is not a Solana address`);
  return p;
};

async function agentJson(a: sol.SolAgent, epoch: bigint) {
  const now = Math.floor(Date.now() / 1000);
  const rules = a.exists ? await sol.readSwapRules(a.wallet, a.agentId).catch(() => null) : null;
  const buys = (rules?.buyMints ?? []).map((m) => sol.tokenByMint(m)?.symbol ?? sol.short(m));
  return {
    // trading: may buy back what it pays with; auto-buy: buys only; payments: no swapping
    kind: !buys.length ? "payments" : buys.length === 1 ? "autobuy" : "trader",
    swap: rules && buys.length ? { dex: rules.dexProgram.toBase58(), buy: buys } : null,
    id: Buffer.from(a.agentId).toString("hex"), address: a.address.toBase58(), label: a.label, sessionKey: a.sessionKey.toBase58(),
    validUntil: a.validUntil, nonce: a.nonce.toString(), paused: a.paused, exists: a.exists, killed: a.exists && a.epoch !== epoch,
    expired: a.exists && now > a.validUntil, active: a.exists && !a.paused && a.epoch === epoch && now <= a.validUntil,
    limits: a.limits.map((l) => ({
      mint: l.mint.toBase58(), symbol: sol.tokenByMint(l.mint)?.symbol ?? "?", decimals: sol.tokenByMint(l.mint)?.decimals ?? 0,
      maxPerPeriod: l.maxPerPeriod.toString(), cosignAbove: l.cosignAbove.toString(), period: l.period, remaining: sol.remaining(l).toString(),
      used: (l.maxPerPeriod - sol.remaining(l)).toString(),
      resetsAt: now >= l.windowStart + l.period ? now + l.period : l.windowStart + l.period,
      text: `${sol.fmt(l.mint, l.maxPerPeriod - sol.remaining(l))} of ${sol.fmt(l.mint, l.maxPerPeriod)}`,
    })),
  };
}
const opJson = (o: store.SolOpRow) => ({ ...o, reasons: JSON.parse(o.reasons), llm: o.llm ? JSON.parse(o.llm) : null });
const dexJson = () => (sol.dex ? { program: sol.dex.programId.toBase58(), kind: sol.solDep.dex!.kind, pools: sol.solDep.dex!.pools } : null);

export function mountSolana(app: Hono) {
  app.get("/v1/sol/config", (c) =>
    send(c, {
      cluster: sol.solDep.cluster, programId: sol.program.programId.toBase58(), rpc: sol.solDep.rpc, tokens: sol.solDep.tokens,
      guardian: sol.guardian.publicKey.toBase58(), relayer: sol.relayer.publicKey.toBase58(), dex: dexJson(),
      staking: sol.solDep.staking ? { programId: sol.solDep.staking.programId, mint: sol.solDep.staking.mint, decimals: sol.solDep.staking.decimals } : null,
    }),
  );
  mountStaking(app, send);
  mountCases(app, send);

  app.get("/v1/sol/wallets", async (c) => send(c, { wallets: (await sol.listWallets(key(c.req.query("owner") ?? "", "owner"))).map((w) => w.toBase58()) }));

  app.get("/v1/sol/wallets/:wallet", async (c) => {
    const w = await sol.readWallet(key(c.req.param("wallet"), "wallet"));
    if (!w) throw new ClientError("not a Killswitch wallet on Solana");
    const agents = await sol.listAgents(w.address);
    // funding from the owner's own wallet, per token (only those set)
    const funding = (await Promise.all(Object.values(sol.solDep.tokens).map(async (t) => {
      const f = await sol.readFunding(w.address, new PublicKey(t.mint));
      return f && { symbol: t.symbol, mint: t.mint, decimals: t.decimals, source: f.source.toBase58(), sourceOwner: f.sourceOwner?.toBase58() ?? null, maxPerPeriod: f.maxPerPeriod.toString(), period: f.period,
        usedThisPeriod: f.usedThisPeriod.toString(), resetsAt: f.resetsAt, approved: f.approved.toString(), sourceBalance: f.sourceBalance.toString(), available: f.available.toString() };
    }))).filter(Boolean);
    return send(c, {
      funding,
      address: w.address.toBase58(), owner: w.owner.toBase58(), guardian: w.guardian.toBase58(), epoch: w.epoch.toString(),
      vault: sol.vaultAta(w.address, new PublicKey(Object.values(sol.solDep.tokens)[0].mint)).toBase58(),
      balances: await sol.balances(w.address), agents: await Promise.all(agents.map((a) => agentJson(a, w.epoch))),
    });
  });

  app.get("/v1/sol/wallets/:wallet/agents/:id", async (c) => {
    const w = key(c.req.param("wallet"), "wallet");
    const wallet = await sol.readWallet(w);
    const id = c.req.param("id");
    if (!wallet || !/^[0-9a-fA-F]{64}$/.test(id)) throw new ClientError("unknown wallet or agent");
    const a = await sol.readAgent(w, Uint8Array.from(Buffer.from(id, "hex")));
    return send(c, a ? await agentJson(a, wallet.epoch) : { exists: false });
  });

  app.get("/v1/sol/wallets/:wallet/ops", (c) => send(c, { ops: store.opsOf(key(c.req.param("wallet"), "wallet").toBase58()).map(opJson) }));

  app.post("/v1/sol/ops", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body) throw new ClientError("expected JSON");
    return send(c, await guard.submit(body));
  });

  // x402: an agent's own account for a token (where an x402 payment is funded to), and what it holds
  app.get("/v1/sol/x402/account", async (c) => {
    const w = key(c.req.query("wallet") ?? "", "wallet");
    const id = c.req.query("agentId") ?? "";
    const mint = key(c.req.query("mint") ?? "", "mint");
    if (!/^[0-9a-fA-F]{64}$/.test(id)) throw new ClientError("agentId must be 32 bytes in hex");
    const a = await sol.readAgent(w, Uint8Array.from(Buffer.from(id, "hex")));
    if (!a?.exists) throw new ClientError("unknown agent");
    const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
    const account = getAssociatedTokenAddressSync(mint, a.sessionKey, true);
    return send(c, { account: account.toBase58(), balance: ((await sol.tokenAccountOwner(account)) ? await sol.tokenBalance(account) : 0n).toString() });
  });
  // x402: what's left in an agent's x402 account goes back to the vault (the agent signs, the relay pays the fee)
  app.post("/v1/sol/x402/sweep", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body) throw new ClientError("expected JSON");
    return send(c, await guard.sweepX402(body));
  });

  // swaps: what a swap would give now, and an agent's signed swap through the guardian
  app.get("/v1/sol/quote", async (c) => send(c, await guard.quoteSwap(c.req.query("sell") ?? "", c.req.query("buy") ?? "", c.req.query("amountIn") ?? "")));
  app.post("/v1/sol/swaps", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body) throw new ClientError("expected JSON");
    return send(c, await guard.submitSwap(body));
  });

  app.get("/v1/sol/ops/:id", (c) => {
    const o = store.getOp(c.req.param("id"));
    if (!o) throw new ClientError("unknown op");
    return send(c, opJson(o));
  });

  app.post("/v1/sol/ops/:id/decision", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.approve !== "boolean" || !body.signature) throw new ClientError("approve (true/false) and signature are required");
    return send(c, await guard.decide(c.req.param("id"), body.approve, String(body.signature)));
  });

  // The app builds the owner's transactions (create wallet, add agent, pause, …), Phantom signs them, and the relay
  // sends them through its own Solana connection, so the browser never needs an RPC (or our RPC key). Only
  // Killswitch-related transactions, fully signed, are forwarded; the owner pays the fee.
  app.get("/v1/sol/blockhash", async (c) => send(c, await sol.conn.getLatestBlockhash("confirmed")));
  // the owner's own Killswitch transactions, and $KILL staking / guardian bonds (the person's own KILL)
  const ours = [sol.program.programId, ...(stakingProgram ? [stakingProgram.programId] : [])];
  const allowed = [...ours, SystemProgram.programId, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, ComputeBudgetProgram.programId];
  app.post("/v1/sol/tx", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    let tx: Transaction;
    try {
      tx = Transaction.from(Buffer.from(String(body.tx ?? ""), "base64"));
    } catch {
      throw new ClientError("not a Solana transaction");
    }
    if (!tx.instructions.some((i) => ours.some((p) => p.equals(i.programId)))) throw new ClientError("only Killswitch transactions are sent");
    if (tx.instructions.some((i) => !allowed.some((p) => p.equals(i.programId)))) throw new ClientError("unexpected program in the transaction");
    if (!tx.verifySignatures()) throw new ClientError("the transaction is not fully signed");
    const raw = tx.serialize();
    let sig: string;
    try {
      sig = await sol.conn.sendRawTransaction(raw, { preflightCommitment: "confirmed" });
    } catch (e: any) {
      const pe = sol.programError(e?.logs ?? e?.transactionLogs, String(e?.message ?? e).split(String.fromCharCode(10))[0]);
      throw new ClientError(pe.human);
    }
    const res = await sol.conn.confirmTransaction({ signature: sig, blockhash: tx.recentBlockhash!, lastValidBlockHeight: Number(body.lastValidBlockHeight ?? 0) || (await sol.conn.getBlockHeight()) + 150 }, "confirmed");
    if (res.value.err) throw new ClientError(`failed on-chain: ${JSON.stringify(res.value.err)}`);
    return send(c, { tx: sig });
  });

  // testnet only: a little SOL for a new owner (once per address and per visitor a day), so Phantom can sign
  const dripped = new Map<string, number>();
  app.post("/v1/sol/gas", async (c) => {
    if (sol.solDep.cluster === "mainnet-beta") throw new ClientError("no gas drip on mainnet");
    const body = await c.req.json().catch(() => ({}));
    const to = key(String(body.address ?? ""), "address");
    if ((await sol.solBalance(to)) >= 0.02) return send(c, { sent: false, reason: "already has enough SOL" });
    const ip = c.req.header("x-real-ip")?.trim() || "local";
    const day = 86_400_000, t = Date.now();
    const ks = [to.toBase58(), `ip:${ip}`];
    if (ks.some((k) => (dripped.get(k) ?? 0) > t - day)) throw new ClientError("already sent test SOL in the last 24 hours");
    for (const k of ks) dripped.set(k, t);
    return send(c, { sent: true, sol: 0.05, tx: await sol.sendSol(to, 0.05) });
  });

  // testnet only: 1,000 of a faucet token into a wallet's vault, once per wallet per day
  const fauceted = new Map<string, number>();
  app.post("/v1/sol/faucet", async (c) => {
    if (sol.solDep.cluster === "mainnet-beta") throw new ClientError("no faucet on mainnet");
    const body = await c.req.json().catch(() => ({}));
    const w = key(String(body.wallet ?? ""), "wallet");
    if (!(await sol.readWallet(w))) throw new ClientError("not a Killswitch wallet on Solana");
    const t = Object.values(sol.solDep.tokens).find((x) => x.faucet && (!body.token || x.symbol === body.token));
    if (!t) throw new ClientError("no faucet token");
    const last = fauceted.get(w.toBase58()) ?? 0;
    if (last > Date.now() - 86_400_000) throw new ClientError("already sent test tokens to this wallet in the last 24 hours");
    fauceted.set(w.toBase58(), Date.now());
    const tx = await sol.faucet(w, t, 1_000n * 10n ** BigInt(t.decimals));
    return send(c, { sent: `1,000 ${t.symbol}`, tx });
  });

  // claude.ai / ChatGPT on Solana (only where hosted connections are on: they need the master key)
  if (keystoreReady()) mountSolanaRemote(app);

  startWatcher();
  console.log(`[solana] relay on ${sol.solDep.cluster} · program ${sol.program.programId.toBase58()} · guardian ${sol.guardian.publicKey.toBase58()}`);
}

/** Agent payments that didn't come through this relay (someone used an agent's key directly): pause that agent. */
function startWatcher() {
  const parser = new anchor.EventParser(sol.program.programId, new anchor.BorshCoder(sol.program.idl as any));
  sol.conn.onLogs(sol.program.programId, (l) => {
    handle(l).catch((e) => console.error("[solana][watcher] failed to review", l.signature, e?.message ?? e));
  }, "confirmed");

  async function handle(l: { err: unknown; logs: string[]; signature: string }) {
    if (l.err) return;
    for (const ev of parser.parseLogs(l.logs)) {
      const kind = ev.name.toLowerCase();
      if (kind !== "agentpaid" && kind !== "agentswapped") continue;
      const d = ev.data as any;
      if ((d.submitter as PublicKey).equals(sol.relayer.publicKey)) continue; // ours
      const wallet = d.wallet as PublicKey;
      const agentId = Uint8Array.from(d.agentId);
      const agent = await sol.readAgent(wallet, agentId);
      console.log(`[solana][watcher] bypass on ${sol.short(wallet)} agent ${Buffer.from(agentId).toString("hex").slice(0, 8)} tx ${l.signature}`);
      const swap = kind === "agentswapped";
      store.insertOp({
        id: `bypass-${l.signature}`, wallet: wallet.toBase58(), agent_id: Buffer.from(agentId).toString("hex"), nonce: Number(d.nonce.toString()),
        mint: ((swap ? d.inMint : d.mint) as PublicKey).toBase58(), recipient: ((swap ? d.outMint : d.to) as PublicKey).toBase58(), recipient_owner: null,
        amount: (swap ? d.spent : d.amount).toString(), deadline: 0, signature: null, intent: null, source: "bypass", status: "rejected",
        summary: swap
          ? `swapped ${sol.fmt(d.inMint, BigInt(d.spent.toString()))} for ${sol.fmt(d.outMint, BigInt(d.got.toString()))} around the relay`
          : `send ${sol.fmt(d.mint, BigInt(d.amount.toString()))} around the relay`,
        kind: swap ? "swap" : "transfer", out_mint: swap ? (d.outMint as PublicKey).toBase58() : null,
      });
      if (agent && agent.exists && !agent.paused) {
        await sol.guardianPause(wallet, agent.address).catch((e) => console.error("[solana][watcher] pause failed", e?.message));
        store.updateOp(`bypass-${l.signature}`, { verdict: "reject", reasons: JSON.stringify(["submitted directly on-chain, bypassing the Killswitch relay: agent paused"]) });
      }
    }
  }
}
