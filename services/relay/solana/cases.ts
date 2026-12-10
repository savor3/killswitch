// Guardian loss reports on Solana: a wallet owner reports that an agent payment the guardian let through lost them
// money; the slasher (the team: one wallet on testnet, a Squads multisig on mainnet) opens a case on-chain against the
// wallet's guardian (solana/programs/ks_kill) or declines the report; when the case's challenge window ends, the relay
// carries it out (anyone may), and the owner is repaid first from the guardian's bond.
import type { Hono } from "hono";
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519";
import { randomUUID } from "node:crypto";
import { db, now } from "../db.js";
import { ClientError } from "../guardian.js";
import * as sol from "./chain.js";
import * as store from "./store.js";
import { stakingProgram } from "./staking.js";

db.exec(`
CREATE TABLE IF NOT EXISTS sol_loss_reports (
  id TEXT PRIMARY KEY,
  wallet TEXT NOT NULL,
  op_id TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,          -- who reported (the wallet owner): repaid first
  guardian TEXT NOT NULL,       -- the wallet's guardian when it happened
  mint TEXT NOT NULL,
  amount TEXT NOT NULL,         -- what the payment sent (raw)
  text TEXT NOT NULL,
  status TEXT NOT NULL,         -- review | open | paid | dropped | declined
  case_id INTEGER,
  executable_at INTEGER,
  reason TEXT,                  -- why declined or dropped
  tx TEXT,                      -- the payout
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sol_loss_reports_wallet ON sol_loss_reports(wallet, created_at);
`);
export type Report = {
  id: string; wallet: string; op_id: string; owner: string; guardian: string; mint: string; amount: string; text: string; status: string;
  case_id: number | null; executable_at: number | null; reason: string | null; tx: string | null; created_at: number; updated_at: number;
};
const update = (id: string, p: Partial<Report>) => {
  const k = Object.keys(p);
  db.prepare(`UPDATE sol_loss_reports SET ${k.map((x) => `${x} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...k.map((x) => (p as any)[x]), now(), id);
};
const get = (id: string) => db.prepare(`SELECT * FROM sol_loss_reports WHERE id = ?`).get(id) as Report | undefined;

/** What the owner signs to report a loss (the app builds the same text). */
export const reportMessage = (opId: string, text: string) => `Killswitch: I report a loss on operation ${opId}. ${text}`;
/** What the slasher signs to decline a report without opening a case. */
export const declineMessage = (id: string) => `Killswitch: decline loss report ${id}`;

function sigOk(sig: string, msg: string, key: PublicKey) {
  try {
    const b = /^(0x)?[0-9a-fA-F]{128}$/.test(sig) ? Buffer.from(sig.replace(/^0x/, ""), "hex") : Buffer.from(sol.bs58.decode(sig));
    return ed25519.verify(b, new TextEncoder().encode(msg), key.toBytes());
  } catch {
    return false;
  }
}

export function mountCases(app: Hono, send: (c: any, v: unknown) => Response) {
  const st = sol.solDep.staking;
  if (!st || !stakingProgram) return;
  const prog = stakingProgram;
  const acc = prog.account as any;
  const registry = new PublicKey(st.registry);
  const mint = new PublicKey(st.mint);
  const pda = (...s: Buffer[]) => PublicKey.findProgramAddressSync(s, prog.programId)[0];
  const le8 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const guardianPda = (g: PublicKey) => pda(Buffer.from("guardian"), registry.toBuffer(), g.toBuffer());
  const casePda = (id: number) => pda(Buffer.from("case"), registry.toBuffer(), le8(id));

  /** The wallet's guardian, its bond, and who decides cases (the app shows the badge, and the team page to the slasher). */
  app.get("/v1/sol/guardian", async (c) => {
    const w = sol.pk(c.req.query("wallet") ?? "");
    const wallet = w ? await sol.readWallet(w) : null;
    const r = await acc.registry.fetch(registry);
    const g = wallet ? await acc.guardianAccount.fetchNullable(guardianPda(wallet.guardian)) : null;
    const bond = g ? BigInt(g.bond.toString()) : 0n;
    const active = !!g && bond >= BigInt(r.bondAmount.toString()) && (r.openToAll || g.approved) && g.exitReadyAt.toNumber() === 0;
    return send(c, {
      guardian: wallet?.guardian.toBase58() ?? null, bond: bond.toString(), active, decimals: st.decimals, symbol: "KILL",
      slasher: r.slasher.toBase58(), caseCount: Number(r.caseCount), maxBps: r.maxBps, challengeWindow: r.challengeWindow.toNumber(),
      programId: prog.programId.toBase58(), registry: registry.toBase58(), mint: mint.toBase58(),
    });
  });

  /** The owner reports a loss on one of their wallet's agent payments (signed with their wallet). */
  app.post("/v1/sol/reports", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const op = store.getOp(String(b.opId ?? ""));
    if (!op || op.wallet !== b.wallet) throw new ClientError("unknown operation for this wallet");
    if (op.status !== "confirmed") throw new ClientError("only a payment that went through can be reported");
    const text = String(b.text ?? "").trim().slice(0, 150);
    if (!text) throw new ClientError("say what went wrong");
    const wallet = await sol.readWallet(new PublicKey(op.wallet));
    if (!wallet) throw new ClientError("not a Killswitch wallet");
    if (!sigOk(String(b.signature ?? ""), reportMessage(op.id, text), wallet.owner)) throw new ClientError("the report must be signed by the wallet's owner");
    if (db.prepare(`SELECT 1 FROM sol_loss_reports WHERE op_id = ?`).get(op.id)) throw new ClientError("this payment was already reported");
    const id = randomUUID();
    const t = now();
    db.prepare(`INSERT INTO sol_loss_reports (id, wallet, op_id, owner, guardian, mint, amount, text, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'review', ?, ?)`)
      .run(id, op.wallet, op.id, wallet.owner.toBase58(), wallet.guardian.toBase58(), op.mint, op.amount, text, t, t);
    return send(c, get(id));
  });

  /** A wallet's reports (its owner's view), or every report (the team's view). */
  app.get("/v1/sol/reports", (c) => {
    const w = c.req.query("wallet");
    const rows = w
      ? db.prepare(`SELECT * FROM sol_loss_reports WHERE wallet = ? ORDER BY created_at DESC`).all(w)
      : db.prepare(`SELECT * FROM sol_loss_reports ORDER BY created_at DESC LIMIT 200`).all();
    return send(c, { reports: rows });
  });

  /** The slasher opened the case on-chain: link it to the report (checked against the chain). */
  app.post("/v1/sol/reports/:id/opened", async (c) => {
    const r = get(c.req.param("id"));
    if (!r || r.status !== "review") throw new ClientError("no report waiting for a case");
    const b = await c.req.json().catch(() => ({}));
    const id = Number(b.caseId);
    const k = Number.isInteger(id) ? await acc.case.fetchNullable(casePda(id)) : null;
    if (!k || k.status !== 1 || k.victim.toBase58() !== r.owner || k.guardian.toBase58() !== r.guardian) throw new ClientError("no open case on-chain for this report's owner and guardian");
    update(r.id, { status: "open", case_id: id, executable_at: k.executableAt.toNumber() });
    return send(c, get(r.id));
  });

  /** The slasher declines a report without a case (signed by the slasher). */
  app.post("/v1/sol/reports/:id/decline", async (c) => {
    const r = get(c.req.param("id"));
    if (!r || r.status !== "review") throw new ClientError("no report waiting");
    const b = await c.req.json().catch(() => ({}));
    const reg = await acc.registry.fetch(registry);
    if (!sigOk(String(b.signature ?? ""), declineMessage(r.id), reg.slasher)) throw new ClientError("only the slasher can decline a report");
    update(r.id, { status: "declined", reason: String(b.reason ?? "").slice(0, 200) || "not a guardian fault" });
    return send(c, get(r.id));
  });

  // ---- carry out cases whose window has ended (anyone may; the relayer pays the fee), and follow drops
  async function sweep() {
    const open = db.prepare(`SELECT * FROM sol_loss_reports WHERE status = 'open'`).all() as Report[];
    for (const r of open) {
      try {
        const k = await acc.case.fetch(casePda(r.case_id!));
        if (k.status === 2) {
          update(r.id, { status: "dropped", reason: "dropped by the team" });
          continue;
        }
        if (k.status === 3) {
          update(r.id, { status: "paid" });
          continue;
        }
        if (Math.floor(Date.now() / 1000) < k.executableAt.toNumber()) continue;
        const reg = await acc.registry.fetch(registry);
        const victim = await sol.ensureTokenAccount(mint, k.victim);
        const treasury = await sol.ensureTokenAccount(mint, reg.treasury);
        const tx = await prog.methods.execute()
          .accounts({ registry, case: casePda(r.case_id!), guardian: guardianPda(k.guardian), mint, vault: reg.vault, victimAccount: victim, treasuryAccount: treasury, tokenProgram: TOKEN_PROGRAM_ID } as any)
          .rpc();
        update(r.id, { status: "paid", tx });
        console.log(`[solana][cases] case ${r.case_id} carried out: ${r.owner} repaid from the guardian's bond (${tx})`);
      } catch (e: any) {
        console.error(`[solana][cases] case ${r.case_id}: ${e?.message ?? e}`);
      }
    }
  }
  setInterval(() => sweep().catch(() => {}), 60_000);
}
