// Guardian loss reports on Base: a wallet owner reports that an agent payment the guardian let through lost them money;
// the slasher's owner (the team: one wallet on testnet, a Safe on mainnet) opens a case on-chain against the wallet's
// guardian (token/src/MultisigSlasher.sol) or declines the report; when the case's challenge window ends, the relay
// carries it out (anyone may), and the owner is repaid first from the guardian's bond. The same as on Solana
// (solana/cases.ts), with the owner's signature checked the Ethereum way.
import type { Hono } from "hono";
import { parseAbi, recoverMessageAddress, type Address, type Hex } from "viem";
import { randomUUID } from "node:crypto";
import { db, now } from "./db.js";
import * as store from "./db.js";
import { ClientError } from "./guardian.js";
import * as chain from "./chain.js";

db.exec(`
CREATE TABLE IF NOT EXISTS loss_reports (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,        -- lowercase
  op_id TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,          -- who reported (the wallet owner): repaid first
  guardian TEXT NOT NULL,       -- the wallet's guardian when it happened
  summary TEXT,                 -- what the payment was ("send 1 USDC to 0x…")
  text TEXT NOT NULL,
  status TEXT NOT NULL,         -- review | open | paid | dropped | declined
  case_id INTEGER,
  executable_at INTEGER,
  reason TEXT,
  tx TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS loss_reports_account ON loss_reports(account, created_at);
`);
type Report = {
  id: string; account: string; op_id: string; owner: string; guardian: string; summary: string | null; text: string; status: string;
  case_id: number | null; executable_at: number | null; reason: string | null; tx: string | null; created_at: number; updated_at: number;
};
const update = (id: string, p: Partial<Report>) => {
  const k = Object.keys(p);
  db.prepare(`UPDATE loss_reports SET ${k.map((x) => `${x} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...k.map((x) => (p as any)[x]), now(), id);
};
const get = (id: string) => db.prepare(`SELECT * FROM loss_reports WHERE id = ?`).get(id) as Report | undefined;

/** What the owner signs to report a loss, and what the slasher's owner signs to decline one (the app builds the same). */
export const reportMessage = (opId: string, text: string) => `Killswitch: I report a loss on operation ${opId}. ${text}`;
export const declineMessage = (id: string) => `Killswitch: decline loss report ${id}`;

const REGISTRY = parseAbi([
  "function guardians(address) view returns (uint256 bond, uint64 exitReadyAt, bool approved, uint32 openCases)",
  "function isActive(address) view returns (bool)",
  "function bondAmount() view returns (uint256)",
]);
const SLASHER = parseAbi([
  "function owner() view returns (address)",
  "function challengeWindow() view returns (uint256)",
  "function maxBps() view returns (uint256)",
  "function casesCount() view returns (uint256)",
  "function cases(uint256) view returns (address guardian, uint16 bps, uint64 executableAt, uint8 status, address victim, uint256 loss, string evidence)",
  "function execute(uint256 id)",
]);

const signedBy = async (msg: string, sig: unknown, who: string) => {
  const s = await recoverMessageAddress({ message: msg, signature: String(sig ?? "") as Hex }).catch(() => null);
  return !!s && s.toLowerCase() === who.toLowerCase();
};

export function mountCases(app: Hono, send: (c: any, v: unknown) => Response) {
  const bonds = (chain.dep as any).bonds as { kill: Address; registry: Address; slasher: Address } | undefined;
  if (!bonds) return;
  const b = bonds;
  const rd = (address: Address, abi: any, functionName: string, args: unknown[] = []) => chain.pub.readContract({ address, abi, functionName, args } as any) as Promise<any>;
  const caseOf = async (id: number) => {
    const c = await rd(b.slasher, SLASHER, "cases", [BigInt(id)]);
    return { guardian: c[0] as Address, bps: Number(c[1]), executableAt: Number(c[2]), status: Number(c[3]), victim: c[4] as Address, loss: c[5] as bigint };
  };

  /** The wallet's guardian, its bond, and who decides cases (the app shows the badge, and the team section). */
  app.get("/v1/guardian", async (c) => {
    const account = (c.req.query("account") ?? "") as Address;
    const guardian = /^0x[0-9a-fA-F]{40}$/.test(account) ? ((await chain.readAccount(account)).guardian as Address) : (chain.guardianAccount.address as Address);
    const [g, active, bondAmount, slasher, window, maxBps, count] = await Promise.all([
      rd(b.registry, REGISTRY, "guardians", [guardian]), rd(b.registry, REGISTRY, "isActive", [guardian]), rd(b.registry, REGISTRY, "bondAmount"),
      rd(b.slasher, SLASHER, "owner"), rd(b.slasher, SLASHER, "challengeWindow"), rd(b.slasher, SLASHER, "maxBps"), rd(b.slasher, SLASHER, "casesCount"),
    ]);
    return send(c, {
      guardian, bond: g[0].toString(), bondAmount: bondAmount.toString(), active, decimals: 18, symbol: "KILL",
      slasher, slasherContract: b.slasher, registry: b.registry, caseCount: Number(count), maxBps: Number(maxBps), challengeWindow: Number(window),
    });
  });

  /** The owner reports a loss on one of their wallet's agent payments (signed with their wallet). */
  app.post("/v1/reports", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const op = store.getOp(String(body.opId ?? ""));
    if (!op || op.account !== String(body.account ?? "").toLowerCase()) throw new ClientError("unknown operation for this wallet");
    if (op.status !== "confirmed") throw new ClientError("only a payment that went through can be reported");
    const text = String(body.text ?? "").trim().slice(0, 150);
    if (!text) throw new ClientError("say what went wrong");
    const { owner, guardian } = await chain.readAccount(op.account as Address);
    if (!(await signedBy(reportMessage(op.id, text), body.signature, owner))) throw new ClientError("the report must be signed by the wallet's owner");
    if (db.prepare(`SELECT 1 FROM loss_reports WHERE op_id = ?`).get(op.id)) throw new ClientError("this payment was already reported");
    const id = randomUUID();
    const t = now();
    db.prepare(`INSERT INTO loss_reports (id, account, op_id, owner, guardian, summary, text, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'review', ?, ?)`)
      .run(id, op.account, op.id, owner.toLowerCase(), (guardian as string).toLowerCase(), op.summary, text, t, t);
    return send(c, get(id));
  });

  /** A wallet's reports (its owner's view), or every report (the team's view). */
  app.get("/v1/reports", (c) => {
    const a = c.req.query("account");
    const rows = a
      ? db.prepare(`SELECT * FROM loss_reports WHERE account = ? ORDER BY created_at DESC`).all(a.toLowerCase())
      : db.prepare(`SELECT * FROM loss_reports ORDER BY created_at DESC LIMIT 200`).all();
    return send(c, { reports: rows });
  });

  /** The slasher's owner opened the case on-chain: link it to the report (checked against the chain). */
  app.post("/v1/reports/:id/opened", async (c) => {
    const r = get(c.req.param("id"));
    if (!r || r.status !== "review") throw new ClientError("no report waiting for a case");
    const body = await c.req.json().catch(() => ({}));
    const id = Number(body.caseId);
    const k = Number.isInteger(id) ? await caseOf(id).catch(() => null) : null;
    if (!k || k.status !== 1 || k.victim.toLowerCase() !== r.owner || k.guardian.toLowerCase() !== r.guardian) throw new ClientError("no open case on-chain for this report's owner and guardian");
    update(r.id, { status: "open", case_id: id, executable_at: k.executableAt });
    return send(c, get(r.id));
  });

  /** The slasher's owner declines a report without a case. */
  app.post("/v1/reports/:id/decline", async (c) => {
    const r = get(c.req.param("id"));
    if (!r || r.status !== "review") throw new ClientError("no report waiting");
    const body = await c.req.json().catch(() => ({}));
    const slasher = (await rd(b.slasher, SLASHER, "owner")) as string;
    if (!(await signedBy(declineMessage(r.id), body.signature, slasher))) throw new ClientError("only the team (the slasher's owner) can decline a report");
    update(r.id, { status: "declined", reason: String(body.reason ?? "").slice(0, 200) || "not a guardian fault" });
    return send(c, get(r.id));
  });

  // ---- carry out cases whose window has ended (anyone may; the relayer pays the gas), and follow drops
  async function sweep() {
    for (const r of db.prepare(`SELECT * FROM loss_reports WHERE status = 'open'`).all() as Report[]) {
      try {
        const k = await caseOf(r.case_id!);
        if (k.status === 2) update(r.id, { status: "dropped", reason: "dropped by the team" });
        else if (k.status === 3) update(r.id, { status: "paid" });
        else if (Math.floor(Date.now() / 1000) >= k.executableAt) {
          const hash = await chain.relayer.writeContract({ address: b.slasher, abi: SLASHER, functionName: "execute", args: [BigInt(r.case_id!)] } as any);
          await chain.pub.waitForTransactionReceipt({ hash });
          update(r.id, { status: "paid", tx: hash });
          console.log(`[cases] case ${r.case_id} carried out: ${r.owner} repaid from the guardian's bond (${hash})`);
        }
      } catch (e: any) {
        console.error(`[cases] case ${r.case_id}: ${e?.shortMessage ?? e?.message ?? e}`);
      }
    }
  }
  setInterval(() => sweep().catch(() => {}), 60_000);
}
