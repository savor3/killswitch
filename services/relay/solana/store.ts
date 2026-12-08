// Solana operations in the relay's SQLite file, in their own tables: Solana addresses are case-sensitive, and the Base
// tables lowercase theirs.
import { db, now } from "../db.js";

db.exec(`
CREATE TABLE IF NOT EXISTS sol_ops (
  id TEXT PRIMARY KEY,
  wallet TEXT NOT NULL,
  agent_id TEXT NOT NULL,        -- hex
  nonce INTEGER NOT NULL,
  mint TEXT NOT NULL,
  recipient TEXT NOT NULL,       -- the token account paid
  recipient_owner TEXT,          -- who owns it: the person paid
  amount TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  signature TEXT,                -- the agent's signature, hex
  intent TEXT,
  source TEXT NOT NULL,          -- relay | bypass
  status TEXT NOT NULL,          -- pending | confirmed | blocked | held | rejected | failed | denied
  verdict TEXT,
  score INTEGER DEFAULT 0,
  reasons TEXT DEFAULT '[]',
  summary TEXT,
  cosigned INTEGER DEFAULT 0,
  llm TEXT,
  tx TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sol_ops_wallet ON sol_ops(wallet, created_at);
CREATE INDEX IF NOT EXISTS sol_ops_agent ON sol_ops(wallet, agent_id, created_at);
CREATE TABLE IF NOT EXISTS sol_recipients (wallet TEXT NOT NULL, address TEXT NOT NULL, first_seen INTEGER NOT NULL, PRIMARY KEY (wallet, address));
`);
// swaps (added later, in place): kind = transfer | swap; for a swap, mint is what it sells, out_mint what it buys
{
  const cols = (db.prepare(`PRAGMA table_info(sol_ops)`).all() as { name: string }[]).map((c) => c.name);
  for (const [c, t] of [["kind", "TEXT NOT NULL DEFAULT 'transfer'"], ["out_mint", "TEXT"], ["min_out", "TEXT"], ["quote_out", "TEXT"], ["got", "TEXT"]] as const) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE sol_ops ADD COLUMN ${c} ${t}`);
  }
}

export type SolOpRow = {
  id: string; wallet: string; agent_id: string; nonce: number; mint: string; recipient: string; recipient_owner: string | null;
  amount: string; deadline: number; signature: string | null; intent: string | null; source: string; status: string; verdict: string | null;
  score: number; reasons: string; summary: string | null; cosigned: number; llm: string | null; tx: string | null; error: string | null;
  created_at: number; updated_at: number;
  kind: string; out_mint: string | null; min_out: string | null; quote_out: string | null; got: string | null;
};

type NewOp = Omit<SolOpRow, "created_at" | "updated_at" | "score" | "reasons" | "cosigned" | "verdict" | "llm" | "tx" | "error" | "kind" | "out_mint" | "min_out" | "quote_out" | "got">
  & Partial<Pick<SolOpRow, "kind" | "out_mint" | "min_out" | "quote_out">>;
export function insertOp(op: NewOp) {
  const t = now();
  db.prepare(
    `INSERT INTO sol_ops (id, wallet, agent_id, nonce, mint, recipient, recipient_owner, amount, deadline, signature, intent, source, status, summary, kind, out_mint, min_out, quote_out, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(op.id, op.wallet, op.agent_id, op.nonce, op.mint, op.recipient, op.recipient_owner, op.amount, op.deadline, op.signature, op.intent, op.source, op.status, op.summary,
    op.kind ?? "transfer", op.out_mint ?? null, op.min_out ?? null, op.quote_out ?? null, t, t);
}

export function updateOp(id: string, patch: Partial<SolOpRow>) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  db.prepare(`UPDATE sol_ops SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => (patch as any)[k]), now(), id);
}

export const getOp = (id: string) => db.prepare(`SELECT * FROM sol_ops WHERE id = ?`).get(id) as SolOpRow | undefined;
export const opsOf = (wallet: string, limit = 100) =>
  db.prepare(`SELECT * FROM sol_ops WHERE wallet = ? ORDER BY created_at DESC LIMIT ?`).all(wallet, limit) as SolOpRow[];
export const recentOps = (wallet: string, agentId: string, seconds: number) =>
  db.prepare(`SELECT * FROM sol_ops WHERE wallet = ? AND agent_id = ? AND created_at >= ? ORDER BY created_at`).all(wallet, agentId, now() - seconds) as SolOpRow[];

export const isKnownRecipient = (wallet: string, address: string) =>
  !!db.prepare(`SELECT 1 FROM sol_recipients WHERE wallet = ? AND address = ?`).get(wallet, address);
export const addRecipient = (wallet: string, address: string) =>
  db.prepare(`INSERT OR IGNORE INTO sol_recipients (wallet, address, first_seen) VALUES (?, ?, ?)`).run(wallet, address, now());
