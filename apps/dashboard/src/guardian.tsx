// The guardian's bond on Base, in the app (the same as on Solana, solana/guardian.tsx): a badge (the KILL bonded
// behind the guardian that protects this wallet), "Report a loss" on a payment the guardian let through, the owner's
// reports, and the team's cases (only for the slasher's owner: open a case from a report, decline it, drop an open
// case). When a case's window ends, the relay carries it out and the owner is repaid first from the bond.
import { useEffect, useState } from "react";
import { formatUnits, parseAbi, parseUnits, type Address } from "viem";
import type { App } from "./App";
import { Btn, St } from "./kit";
import { Kv } from "./pages";
import { ago, api, short, type Op } from "./lib";

type GuardianInfo = {
  guardian: string; bond: string; bondAmount: string; active: boolean; decimals: number; symbol: string;
  slasher: string; slasherContract: Address; registry: Address; caseCount: number; maxBps: number; challengeWindow: number;
};
type Report = {
  id: string; account: string; op_id: string; owner: string; guardian: string; summary: string | null; text: string;
  status: "review" | "open" | "paid" | "dropped" | "declined"; case_id: number | null; executable_at: number | null; reason: string | null; tx: string | null; created_at: number;
};
const reportMessage = (opId: string, text: string) => `Killswitch: I report a loss on operation ${opId}. ${text}`;
const declineMessage = (id: string) => `Killswitch: decline loss report ${id}`;
/** Testnet: losses are repaid in KILL at the pre-sale price ($0.001), so 1 USDC of loss is 1,000 KILL. */
const KILL_PER_USD = 1000;
const SLASHER = parseAbi([
  "function propose(address guardian, uint16 bps, address victim, uint256 loss, string evidence) returns (uint256)",
  "function drop(uint256 id, string why)",
]);

function useGuardian(app: App) {
  const [g, setG] = useState<GuardianInfo | null>(null);
  useEffect(() => {
    api<GuardianInfo>(`/v1/guardian?account=${app.account}`).then(setG, () => setG(null));
  }, [app.account]);
  return g;
}
const K = (raw: string | bigint, d = 18) => `${Number(formatUnits(BigInt(raw), d)).toLocaleString("en-US", { maximumFractionDigits: 4 })} KILL`;

/** "Protected by the Killswitch guardian · bond 100,000 KILL" */
export function GuardianBadge({ app }: { app: App }) {
  const g = useGuardian(app);
  if (!g) return null;
  return (
    <p className="fine" title="If the guardian approves a payment it should have stopped and you lose money, you're repaid from this bond: report it on the payment, in Activity.">
      <St s={g.active ? "ok" : "off"}>{g.active ? `Protected by the Killswitch guardian · bond ${K(g.bond, g.decimals)}` : "Guardian has no active bond"}</St>
    </p>
  );
}

const STATUS: Record<Report["status"], [string, "ok" | "wait" | "hold" | "bad" | "off"]> = {
  review: ["Under review", "wait"], open: ["Case open", "hold"], paid: ["Repaid from the bond", "ok"], dropped: ["Case dropped", "off"], declined: ["Not accepted", "off"],
};
const reportLine = (r: Report, now: number) =>
  r.status === "open" && r.executable_at
    ? now >= r.executable_at ? "the window has ended: being paid out" : `decision in ${Math.max(1, Math.ceil((r.executable_at - now) / 60))} min (the guardian can answer until then)`
    : r.status === "declined" || r.status === "dropped" ? r.reason ?? "" : r.status === "paid" ? "repaid in KILL from the guardian's bond" : "the team is checking it";
/** "send 1.5 USDC to 0x…" → 1.5 (USD), for the pre-filled repayment */
const usdOf = (summary: string | null) => {
  const m = summary?.match(/([\d.,]+)\s*c?USDC/i);
  return m ? Number(m[1].replace(/,/g, "")) : 0;
};

/** On a payment that went through: report a loss (signed with the owner's wallet). */
export function ReportLoss({ app, op }: { app: App; op: Op }) {
  const [mine, setMine] = useState<Report | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    api<{ reports: Report[] }>(`/v1/reports?account=${app.account}`).then((r) => setMine(r.reports.find((x) => x.op_id === op.id) ?? null), () => setMine(null));
  }, [op.id, app.account]);
  if (op.status !== "confirmed" || op.source === "bypass" || mine === undefined) return null;
  if (mine) {
    const [label, tone] = STATUS[mine.status];
    return (
      <div className="said">
        <span className="lbl">Loss reported</span>
        <p><St s={tone}>{label}</St> {reportLine(mine, Math.floor(Date.now() / 1000))}</p>
      </div>
    );
  }
  const send = async () => {
    setBusy(true);
    setErr("");
    try {
      const t = text.trim();
      const w = app.owner.wallet;
      const signature = await w.signMessage({ account: w.account!, message: reportMessage(op.id, t) });
      setMine(await api<Report>("/v1/reports", { method: "POST", body: JSON.stringify({ account: app.account, opId: op.id, text: t, signature }) }));
    } catch (e: any) {
      setErr(/reject|cancel|denied/i.test(String(e?.message)) ? "Not signed: nothing was sent." : e?.shortMessage ?? e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  };
  return open ? (
    <div className="said">
      <span className="lbl">Report a loss</span>
      <p className="fine">If the guardian let this through when it should have stopped it, and you lost money, the team reviews it and can repay you from the guardian's bond.</p>
      <textarea rows={3} maxLength={150} value={text} onChange={(e) => setText(e.target.value)} placeholder="What went wrong? e.g. I never asked the agent to pay this address." style={{ width: "100%" }} aria-label="What went wrong" />
      {err && <p className="fine">{err}</p>}
      <div className="acts">
        <Btn kind="ink" size="sm" disabled={busy || !text.trim()} busy={busy ? "Sign in your wallet" : null} onClick={send}>Sign and send report</Btn>
        <Btn kind="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Btn>
      </div>
    </div>
  ) : (
    <div className="acts">
      <Btn kind="ghost" size="sm" onClick={() => setOpen(true)}>Report a loss</Btn>
    </div>
  );
}

/** Settings: the owner's reports, and (for the slasher's owner only) the team's cases. */
export function LossReports({ app }: { app: App }) {
  const g = useGuardian(app);
  const [mine, setMine] = useState<Report[]>([]);
  const [all, setAll] = useState<Report[]>([]);
  const team = !!g && g.slasher.toLowerCase() === app.owner.address.toLowerCase();
  const load = () => {
    api<{ reports: Report[] }>(`/v1/reports?account=${app.account}`).then((r) => setMine(r.reports), () => {});
    if (team) api<{ reports: Report[] }>(`/v1/reports`).then((r) => setAll(r.reports), () => {});
  };
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [app.account, team]);
  const now = Math.floor(Date.now() / 1000);
  return (
    <>
      <section className="set">
        <div className="set-h">
          <h2>Loss reports</h2>
          <p>Payments you reported as the guardian's mistake, and what happened. Report one from the payment, in Activity.</p>
        </div>
        <div>
          {mine.length === 0 ? (
            <p className="fine">No reports.</p>
          ) : (
            <div className="group kvs">
              {mine.map((r) => (
                <Kv key={r.id} k={`${r.summary ?? "payment"} · ${ago(r.created_at)}`}>
                  <p><St s={STATUS[r.status][1]}>{STATUS[r.status][0]}</St> {reportLine(r, now)}</p>
                </Kv>
              ))}
            </div>
          )}
        </div>
      </section>
      {team && g && <TeamCases app={app} g={g} reports={all} reload={load} />}
    </>
  );
}

/** A report or case, as a block: its line, the owner's words, the inputs, the buttons. */
const ROW = { display: "grid", gap: 8, padding: "14px 0", borderTop: "1px solid var(--line)" } as const;
const HEAD = { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, flexWrap: "wrap" } as const;
const FIELDS = { display: "flex", flexWrap: "wrap", gap: "10px 24px" } as const;
const FIELD = { display: "grid", gap: 4 } as const;

function TeamCases({ app, g, reports, reload }: { app: App; g: GuardianInfo; reports: Report[]; reload: () => void }) {
  const [pct, setPct] = useState<Record<string, string>>({});
  const [kill, setKill] = useState<Record<string, string>>({});
  const now = Math.floor(Date.now() / 1000);

  const openCase = async (r: Report) => {
    const fresh = await api<GuardianInfo>(`/v1/guardian?account=${r.account}`);
    const id = fresh.caseCount;
    const bps = Math.round(Number(pct[r.id] ?? "10") * 100);
    const loss = parseUnits(kill[r.id] ?? String(usdOf(r.summary) * KILL_PER_USD), g.decimals);
    const ok = await app.ownerTx(`Opening a case against the guardian (report ${r.id.slice(0, 6)})`, g.slasherContract, SLASHER, "propose",
      [r.guardian as Address, bps, r.owner as Address, loss, `report ${r.id.slice(0, 8)}: ${r.text}`.slice(0, 200)],
      { title: "Case opened", text: `Case #${id} is open. The guardian can answer until the window ends; then the owner is repaid from the bond automatically.` });
    if (ok) await api(`/v1/reports/${r.id}/opened`, { method: "POST", body: JSON.stringify({ caseId: id }) }).catch(() => {});
    reload();
  };
  const decline = async (r: Report) => {
    const reason = window.prompt("Why isn't this the guardian's fault? (the owner sees this)") ?? "";
    if (!reason.trim()) return;
    const w = app.owner.wallet;
    const signature = await w.signMessage({ account: w.account!, message: declineMessage(r.id) }).catch(() => "");
    if (signature) await api(`/v1/reports/${r.id}/decline`, { method: "POST", body: JSON.stringify({ reason, signature }) }).catch(() => {});
    reload();
  };
  const drop = async (r: Report) => {
    const why = window.prompt("Why drop this case? (kept on-chain)") ?? "";
    if (!why.trim()) return;
    await app.ownerTx(`Dropping case #${r.case_id}`, g.slasherContract, SLASHER, "drop", [BigInt(r.case_id!), why.slice(0, 200)],
      { title: "Case dropped", text: `Case #${r.case_id} is dropped: nothing is taken from the bond.` });
    reload();
  };

  const waiting = reports.filter((r) => r.status === "review");
  const open = reports.filter((r) => r.status === "open");
  const done = reports.filter((r) => !["review", "open"].includes(r.status)).slice(0, 10);
  return (
    <section className="set">
      <div className="set-h">
        <h2>Guardian cases (team)</h2>
        <p>
          You see this because your wallet decides cases (the slasher's owner; a team multisig on mainnet). Open a case from a report to repay the owner from
          the guardian's bond (up to {g.maxBps / 100}% of it a case), or decline it. The guardian can answer for {Math.round(g.challengeWindow / 60)} min; then
          it's paid out automatically.
        </p>
      </div>
      <div>
        {waiting.length === 0 && open.length === 0 && <p className="fine">No reports waiting.</p>}
        {waiting.map((r) => (
          <div key={r.id} style={ROW}>
            <div style={HEAD}>
              <b>{r.summary ?? "payment"} · {short(r.owner)}</b>
              <span className="lbl">{ago(r.created_at)}</span>
            </div>
            <p>“{r.text}”</p>
            <div style={FIELDS}>
              <label style={FIELD}>
                <span className="lbl">Take from the bond</span>
                <span><input type="text" inputMode="decimal" value={pct[r.id] ?? "10"} onChange={(e) => setPct({ ...pct, [r.id]: e.target.value.replace(/[^0-9.]/g, "") })} style={{ width: "5em" }} aria-label="Percent of the bond" /> %</span>
              </label>
              <label style={FIELD}>
                <span className="lbl">Repay the owner up to</span>
                <span><input type="text" inputMode="decimal" value={kill[r.id] ?? String(usdOf(r.summary) * KILL_PER_USD)} onChange={(e) => setKill({ ...kill, [r.id]: e.target.value.replace(/[^0-9.]/g, "") })} style={{ width: "8em" }} aria-label="Loss in KILL" /> KILL</span>
              </label>
            </div>
            <div className="acts">
              <Btn kind="ink" size="sm" disabled={!!app.busy} onClick={() => openCase(r)}>Open case</Btn>
              <Btn kind="ghost" size="sm" disabled={!!app.busy} onClick={() => decline(r)}>Decline</Btn>
            </div>
          </div>
        ))}
        {open.map((r) => (
          <div key={r.id} style={ROW}>
            <div style={HEAD}>
              <b>Case #{r.case_id} · {r.summary ?? "payment"} · {short(r.owner)}</b>
              <St s="hold">Case open</St>
            </div>
            <p className="fine">{reportLine(r, now)}</p>
            <div className="acts">
              <Btn kind="ghost" size="sm" disabled={!!app.busy || (r.executable_at ?? 0) <= now} onClick={() => drop(r)}>Drop case</Btn>
            </div>
          </div>
        ))}
        {done.length > 0 && (
          <div className="group kvs">
            {done.map((r) => (
              <Kv key={r.id} k={`${r.case_id != null ? `Case #${r.case_id} · ` : ""}${r.summary ?? "payment"} · ${short(r.owner)}`}>
                <p><St s={STATUS[r.status][1]}>{STATUS[r.status][0]}</St> {r.reason ?? ""}</p>
              </Kv>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
