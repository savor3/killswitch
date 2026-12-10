// The Solana pages, dialogs and drawers: the Base app's own (same parts, same styles, same words where they fit),
// on Solana's data. Home, Agents, Activity, Settings; new agent, connect it, stop all, approve, remove, resume,
// deposit, withdraw; one operation and one agent in the drawer.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Btn, Copy, Dialog, Drawer, Empty, Meter, Px, Seg, Sq, St, Tween, HoldButton, toasts, useArrivals, useLatest, useNow, type Tone } from "../kit";
import { ago, api } from "../lib";
import { Icon, agentState, dayKey, dayLabel, num, opState, plural, until, usd, when } from "../ui";
import { Kv, Steps } from "../pages";
import { vaultPda } from "../../../../shared/solana";
import { PublicKey } from "@solana/web3.js";
import { GuardianBadge, LossReports, ReportLoss } from "./guardian";
import { KINDS, SOL_EXPLORER, kindOf, opWhat, shortSol, units, type AgentKind, type ConnectReq, type GrantForm, type SolAgent, type SolApp, type SolOp, type Theme } from "./types";

/** The hosted connector for claude.ai and ChatGPT on Solana. */
const SOL_MCP_URL = `${location.origin}/v1/sol/mcp`;

const stateOf = (o: SolOp) => opState(o as any);
const agentStateOf = (a: SolAgent) => agentState(a as any);

function SecHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="sec-h">
      <h2>{title}</h2>
      {children && <div className="r">{children}</div>}
    </div>
  );
}

function spentToday(a: SolAgent) {
  const l = a.limits[0];
  return l ? { l, used: units(l.used, l.decimals), max: units(l.maxPerPeriod, l.decimals), cos: units(l.cosignAbove, l.decimals) } : null;
}

// ------------------------------------------------------------------ rows and cards
export function OpRow({ app, op, mark }: { app: SolApp; op: SolOp; mark?: "new" | "flash" }) {
  const [label, tone] = stateOf(op);
  return (
    <button type="button" className={`row op ${mark ?? ""} ${tone === "off" ? "dim" : ""}`} onClick={() => app.open({ k: "op", id: op.id })}>
      <Sq s={tone} />
      <span className="t">
        <b>{opWhat(op, app.usdc)}</b>
        <span className="lbl">
          {op.label} · {ago(op.created_at)}
          {op.llm ? " · AI reviewed" : ""}
        </span>
      </span>
      <span className={`st ${tone}`}>{label}</span>
      <Icon name="chevron" size={14} className="go" />
    </button>
  );
}

function AgentRow({ app, a, mark }: { app: SolApp; a: SolAgent; mark?: "new" | "flash" }) {
  const [label, tone] = agentStateOf(a);
  const live = a.exists && !a.killed;
  const s = spentToday(a);
  return (
    <button type="button" className={`row ag ${live ? "" : "gone"} ${mark ?? ""}`} onClick={() => app.open({ k: "agent", id: a.id })}>
      <span className="t">
        <b>{a.label}</b>
        <span className="lbl">{kindOf(a.kind).title}</span>
      </span>
      <span className="bud">
        {s && live ? (
          <>
            <Meter used={s.used} max={s.max} cos={s.cos} label={`${a.label}: spent today`} />
            <span className="lbl">
              <b>{num(s.used, 2)}</b>&nbsp;/ {num(s.max, 2)} {s.l.symbol} today
            </span>
          </>
        ) : (
          <span className="lbl">{a.killed ? "Stopped by the kill switch" : "No longer has access"}</span>
        )}
      </span>
      <span className="lbl exp">{!live ? "" : a.expired ? "Expired" : `${until(a.validUntil)} left`}</span>
      <St s={tone}>{app.guardianPaused(a) ? "Paused by guardian" : label}</St>
      <Icon name="chevron" size={14} className="go" />
    </button>
  );
}

function AgentCard({ app, a, mark }: { app: SolApp; a: SolAgent; mark?: "new" | "flash" }) {
  const [label, tone] = agentStateOf(a);
  const s = spentToday(a);
  return (
    <button type="button" className={`ag-card ${mark ?? ""}`} onClick={() => app.open({ k: "agent", id: a.id })}>
      <span className="ag-card-h">
        <span>
          <b>{a.label}</b>
          <span className="lbl">{kindOf(a.kind).title}</span>
        </span>
        <St s={tone}>{app.guardianPaused(a) ? "Paused by guardian" : label}</St>
      </span>
      {s && <Meter used={s.used} max={s.max} cos={s.cos} label={`${a.label}: spent today`} />}
      <span className="foot">
        {s && (
          <span className="lbl">
            <b>{num(s.used, 2)}</b>&nbsp;/ {num(s.max, 2)} {s.l.symbol} today
          </span>
        )}
        <span className="lbl">{a.expired ? "Expired" : `${until(a.validUntil)} left`}</span>
      </span>
    </button>
  );
}

function cantApprove(app: SolApp, o: SolOp): string | null {
  const a = app.info.agents.find((x) => x.id === o.agent_id);
  if (!a || !a.exists) return "This agent was removed, so the payment can't go through. Deny it to clear it.";
  if (a.killed) return "The kill switch stopped this agent, so the payment can't go through. Deny it to clear it.";
  if (a.paused) return "This agent is paused. Resume it on the Agents page to approve, or deny now.";
  return null;
}

function Approval({ app, op }: { app: SolApp; op: SolOp }) {
  const [denying, setDenying] = useState(false);
  const blocked = cantApprove(app, op);
  return (
    <article className="appr" aria-label="Payment waiting for your approval">
      <div className="appr-h">
        <div className="appr-t">
          <span className="st wait">
            <Sq s="wait" />
            {op.label} wants to
          </span>
          <h3>{opWhat(op, app.usdc)}</h3>
        </div>
        <span className="lbl">{ago(op.created_at)}</span>
      </div>
      {op.reasons.length > 0 && (
        <div className="flags">
          {op.reasons.slice(0, 3).map((r, i) => (
            <span key={i} className="flag">
              <Sq s="hold" />
              {r.charAt(0).toUpperCase() + r.slice(1)}
            </span>
          ))}
        </div>
      )}
      {op.intent && (
        <div className="said">
          <span className="lbl">Agent said</span>
          <q>{op.intent}</q>
        </div>
      )}
      <div className="appr-f">
        <p>{blocked ?? "Nothing has moved. Your signature decides."}</p>
        <div className="acts">
          <Btn kind="ghost" onClick={() => app.open({ k: "op", id: op.id })}>Details</Btn>
          <Btn
            kind="grey"
            disabled={!!app.busy}
            busy={denying && app.busy === `decide-${op.id}` ? "Denying" : null}
            onClick={() => {
              setDenying(true);
              app.decide(op, false).finally(() => setDenying(false));
            }}
          >
            Deny
          </Btn>
          <Btn kind="ink" arrow="→" disabled={!!app.busy || !!blocked} onClick={() => app.ask({ k: "approve", op })}>
            Approve
          </Btn>
        </div>
      </div>
    </article>
  );
}

function Step({ n, done, title, text, children }: { n: number; done: boolean; title: string; text: string; children?: ReactNode }) {
  return (
    <div className={`setup-i ${done ? "done" : ""}`}>
      <St s={done ? "ok" : "off"}>{done ? "Done" : `Step ${n}`}</St>
      <b>{title}</b>
      <p>{text}</p>
      {!done && children}
    </div>
  );
}

// ------------------------------------------------------------------ home
export function HomePage({ app }: { app: SolApp }) {
  const { info, ops, busy, held, usdc } = app;
  useNow(30000);
  const agents = info.agents.filter((a) => a.exists && !a.killed);
  const active = agents.filter((a) => a.active);
  const paused = agents.filter((a) => a.paused);
  const killedAll = info.agents.some((a) => a.killed) && agents.length === 0;
  const tokens = Object.values(app.cfg.tokens).map((t) => ({ t, n: units(info.balances[t.symbol] ?? "0", t.decimals) }));
  const total = tokens.reduce((s, x) => s + x.n * (app.prices[x.t.symbol] ?? 0), 0);
  const exposure = Math.min(total, active.reduce((s, a) => s + a.limits.reduce((v, l) => v + units(l.remaining, l.decimals) * (app.prices[l.symbol] ?? 0), 0), 0));
  const pct = total > 0 ? Math.min(100, (exposure / total) * 100) : 0;
  const funded = total > 0;
  const setupDone = funded && info.agents.length > 0 && ops.length > 0;
  const recent = ops.filter((o) => o.status !== "held").slice(0, 6);
  const marks = useArrivals(recent);
  const agentMarks = useArrivals(agents.map((a) => ({ id: a.id, status: agentStateOf(a)[0] })));

  let tone: Tone = "ok";
  let label = "All clear";
  let headline = "Everything is safe.";
  let sub = active.length ? `${plural(active.length, "agent")} working inside your limits. The guardian is watching.` : "No agents are running right now.";
  if (held.length) {
    tone = "wait";
    label = `${held.length} waiting for you`;
    headline = `${plural(held.length, "payment")} waiting for you.`;
    sub = "An agent tried something unusual. Nothing moves until you decide.";
  } else if (killedAll) {
    tone = "bad";
    label = "All stopped";
    headline = "All agents stopped.";
    sub = "You used the kill switch. Add a new agent to start again.";
  } else if (paused.length) {
    tone = "hold";
    label = `${paused.length} paused`;
    headline = `${plural(paused.length, "agent")} paused.`;
    sub = paused.some(app.guardianPaused)
      ? "The guardian paused an agent after suspicious activity. Review it before you resume it."
      : "You paused it. Resume it on the Agents page when you're ready.";
  }

  return (
    <div className="stack">
      <section className="inst on-ink" data-tone={tone} aria-label="Where things stand">
        <div className="cell cell-status">
          <St s={tone}>{label}</St>
          <h2>{headline}</h2>
          <p>{sub}</p>
          <GuardianBadge app={app} />
          {held.length > 0 && (
            <div className="acts">
              <Btn kind="red" size="sm" arrow="↓" className="down" onClick={() => document.getElementById("approvals")?.scrollIntoView({ behavior: "smooth", block: "start" })}>
                Review
              </Btn>
            </div>
          )}
          {!held.length && paused.length > 0 && (
            <div className="acts">
              <Btn kind="glass" size="sm" arrow="→" onClick={() => app.go("agents")}>Review agents</Btn>
            </div>
          )}
        </div>
        <div className="cell">
          <span className="lbl">Balance</span>
          <div className="big">
            <Tween value={total} format={(n) => usd(n)} />
          </div>
          <div className="toks">
            {tokens.every((x) => x.n === 0) && <span>Empty</span>}
            {tokens.filter((x) => x.n > 0).map((x) => <span key={x.t.symbol}>{num(x.n, x.t.decimals > 6 ? 4 : 2)} {x.t.symbol}</span>)}
            {usdc.faucet && (
              <button type="button" className="link" disabled={!!busy} onClick={app.faucet} title="Test tokens, no value">
                + Add test {usdc.symbol}
              </button>
            )}
          </div>
          <div className="acts">
            <Btn kind="glass" size="sm" onClick={() => app.ask({ k: "deposit" })}>Deposit</Btn>
            <Btn kind="glass" size="sm" disabled={!funded || !!busy} onClick={() => app.ask({ k: "withdraw" })}>Withdraw</Btn>
          </div>
        </div>
        <div className="cell">
          <span className="lbl">Agents can spend today</span>
          <div className="big">
            <Tween value={exposure} format={(n) => usd(n)} />
          </div>
          <Meter used={exposure} max={total} n={24} label="Share of your balance agents could still move today" />
          <p className="foot">{funded ? `${pct.toFixed(0)}% of your balance. Even a hacked agent can't go past it.` : "Add funds to see your exposure."}</p>
        </div>
        <div className="cell cell-stop">
          <span className="lbl">Emergency stop</span>
          <Btn kind="red" full arrow="→" disabled={!!busy || agents.length === 0} onClick={() => app.ask({ k: "kill" })}>
            Stop all agents
          </Btn>
          <p className="foot">{agents.length ? `Cuts off ${plural(agents.length, "agent")} at once, with one signature.` : "No agents to stop."}</p>
        </div>
      </section>

      {held.length > 0 && (
        <section className="sec" id="approvals" style={{ scrollMarginTop: 96 }}>
          <SecHead title="Needs your approval">
            <span className="st wait">{held.length} waiting</span>
          </SecHead>
          {held.map((o) => <Approval key={o.id} app={app} op={o} />)}
        </section>
      )}

      {!setupDone && (
        <section className="sec">
          <SecHead title="Get started">
            <span className="lbl">{[funded, info.agents.length > 0, ops.length > 0].filter(Boolean).length} of 3 done</span>
          </SecHead>
          <div className="setup">
            <Step n={1} done={funded} title="Add funds" text="Move in only what your agents should be able to use.">
              {usdc.faucet ? (
                <Btn kind="ink" size="sm" arrow="→" disabled={!!busy} onClick={app.faucet}>Add 1,000 test {usdc.symbol}</Btn>
              ) : (
                <Btn kind="ink" size="sm" arrow="→" onClick={() => app.ask({ k: "deposit" })}>Deposit</Btn>
              )}
            </Step>
            <Step n={2} done={info.agents.length > 0} title="Add your first agent" text="Set how much it may spend and for how long.">
              <Btn kind="ink" size="sm" arrow="→" disabled={!!busy || !funded} onClick={() => app.ask({ k: "new" })}>Add agent</Btn>
            </Step>
            <Step n={3} done={ops.length > 0} title="Connect your AI" text="Paste one command into Claude, or use the SDK. Its first action shows up here." />
          </div>
        </section>
      )}

      <section className="sec">
        <SecHead title="Agents">
          <button type="button" className="link" onClick={() => app.go("agents")}>
            See all <span className="arr">→</span>
          </button>
        </SecHead>
        <div className="ag-cards">
          {agents.slice().reverse().slice(0, 3).map((a) => <AgentCard key={a.id} app={app} a={a} mark={agentMarks.get(a.id)} />)}
          <button type="button" className="ag-add" disabled={!!busy || !funded} onClick={() => app.ask({ k: "new" })}>
            <Icon name="plus" size={18} />
            {agents.length ? "Add another agent" : info.agents.length ? "Add a new agent" : "Add your first agent"}
          </button>
        </div>
      </section>

      <section className="sec">
        <SecHead title="Recent activity">
          <button type="button" className="link" onClick={() => app.go("activity")}>
            See all <span className="arr">→</span>
          </button>
        </SecHead>
        {recent.length === 0 ? (
          <Empty title="Nothing yet" text="Everything your agents try appears here, live." />
        ) : (
          <div className="list">
            {recent.map((o) => <OpRow key={o.id} app={app} op={o} mark={marks.get(o.id)} />)}
          </div>
        )}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ agents
export function AgentsPage({ app }: { app: SolApp }) {
  const [showOld, setShowOld] = useState(false);
  useNow(30000);
  const live = app.info.agents.filter((a) => a.exists && !a.killed).reverse();
  const old = app.info.agents.filter((a) => !a.exists || a.killed).reverse();
  const marks = useArrivals(app.info.agents.map((a) => ({ id: a.id, status: agentStateOf(a)[0] })));
  const funded = units(app.info.balances[app.usdc.symbol] ?? "0", app.usdc.decimals) > 0;
  return (
    <div className="stack" style={{ gap: 28 }}>
      <div className="page-h">
        <h1>Agents</h1>
      </div>
      <div className="sec-h">
        <p className="intro">Each agent has its own key and can only do what you allowed. Open one to see its limits and history, pause it or remove it.</p>
        <Btn kind="ink" arrow="+" disabled={!!app.busy || !funded} onClick={() => app.ask({ k: "new" })}>Add agent</Btn>
      </div>
      {live.length === 0 ? (
        <Empty title="No active agents" text={funded ? "Add one: set how much it may spend a day, and for how long." : `Add test ${app.usdc.symbol} on Home first, then add an agent.`} />
      ) : (
        <div className="list">
          {live.map((a) => <AgentRow key={a.id} app={app} a={a} mark={marks.get(a.id)} />)}
        </div>
      )}
      {old.length > 0 && (
        <section className="sec">
          <button type="button" className="link" aria-expanded={showOld} onClick={() => setShowOld(!showOld)}>
            <span className="arr" style={{ display: "inline-block", transform: showOld ? "rotate(90deg)" : "none" }}>→</span>
            {plural(old.length, "removed or stopped agent")}
          </button>
          {showOld && (
            <div className="list page">
              {old.map((a) => <AgentRow key={a.id} app={app} a={a} />)}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ activity
type FilterId = "all" | "held" | "stopped" | "done";
const FILTERS: { id: FilterId; label: string; match: (o: SolOp) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "held", label: "Needs you", match: (o) => o.status === "held" },
  { id: "stopped", label: "Blocked", match: (o) => ["blocked", "rejected", "denied", "failed"].includes(o.status) || o.source === "bypass" },
  { id: "done", label: "Completed", match: (o) => o.status === "confirmed" && o.source !== "bypass" },
];

export function ActivityPage({ app }: { app: SolApp }) {
  const { ops, usdc } = app;
  const [f, setF] = useState<FilterId>(() => (app.held.length ? "held" : "all"));
  const [q, setQ] = useState("");
  const [agent, setAgent] = useState("");
  useNow(30000);
  const filter = FILTERS.find((x) => x.id === f)!;
  const agents = useMemo(() => {
    const m = new Map<string, string>();
    for (const o of ops) m.set(o.agent_id, o.label);
    return Array.from(m.entries());
  }, [ops]);
  const needle = q.trim().toLowerCase();
  const shown = ops.filter(
    (o) =>
      filter.match(o) &&
      (!agent || o.agent_id === agent) &&
      (!needle || [opWhat(o, usdc), o.label, o.intent ?? "", o.reasons.join(" "), o.tx ?? ""].join(" ").toLowerCase().includes(needle)),
  );
  const marks = useArrivals(ops);
  const days: [string, SolOp[]][] = [];
  for (const o of shown) {
    const k = dayKey(o.created_at);
    const last = days[days.length - 1];
    if (last && last[0] === k) last[1].push(o);
    else days.push([k, [o]]);
  }
  const download = () => {
    const qq = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
    const head = ["time", "agent", "action", "state", "agent said", "guardian reasons", "transaction", "error", "source", "id"];
    const rows = shown.map((o) => [new Date(o.created_at * 1000).toISOString(), o.label, opWhat(o, usdc), stateOf(o)[0], o.intent ?? "", o.reasons.join("; "), o.tx ?? "", o.error ?? "", o.source, o.id]);
    const blob = new Blob([[head, ...rows].map((r) => r.map(qq).join(",")).join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `killswitch-solana-activity-${shortSol(app.wallet).replace("…", "-")}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  return (
    <div className="stack" style={{ gap: 20 }}>
      <div className="page-h">
        <h1>Activity</h1>
      </div>
      <div className="toolbar">
        <Seg
          label="Show"
          value={f}
          onChange={setF}
          options={FILTERS.map((x) => {
            const n = ops.filter(x.match).length;
            return { id: x.id, label: x.label, n: x.id === "all" ? undefined : n, sq: x.id === "held" && n > 0 ? ("wait" as Tone) : undefined };
          })}
        />
        <label className="search">
          <Icon name="search" size={15} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search activity" aria-label="Search activity" />
        </label>
        {agents.length > 1 && (
          <select className="select" value={agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agent">
            <option value="">Every agent</option>
            {agents.map(([id, label]) => (
              <option key={id} value={id}>
                {label} · {id.slice(0, 6)}
              </option>
            ))}
          </select>
        )}
        <span className="grow" />
        <Btn kind="ghost" size="sm" disabled={!shown.length} onClick={download}>
          <Icon name="download" size={14} /> Export CSV
        </Btn>
      </div>
      {shown.length === 0 ? (
        <Empty
          title={ops.length ? "Nothing here" : "Nothing yet"}
          text={ops.length ? "No activity matches. Try another filter or clear the search." : "Everything your agents try appears here, live: what was sent, what the guardian held, what was blocked."}
        />
      ) : (
        <div key={f}>
          {days.map(([k, list]) => (
            <section key={k} aria-label={dayLabel(list[0].created_at)}>
              <div className="day">
                <span className="lbl">{dayLabel(list[0].created_at)}</span>
                <span className="lbl faint">{list.length}</span>
              </div>
              <div className="list">
                {list.map((o) => <OpRow key={o.id} app={app} op={o} mark={marks.get(o.id)} />)}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ settings
function Set({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <section className="set">
      <div className="set-h">
        <h2>{title}</h2>
        <p>{text}</p>
      </div>
      <div>{children}</div>
    </section>
  );
}
function Layer({ n, title, text }: { n: number; title: string; text: string }) {
  return (
    <div className="layer">
      <span className="lbl">
        <Sq /> Layer {n}
      </span>
      <b>{title}</b>
      <p>{text}</p>
    </div>
  );
}

/** Fund from your own wallet (Phantom, Solflare): the money stays there; when an agent's payment needs more than the
 *  protected wallet holds, the guardian pulls just the shortfall, never more than the daily limit set here and never
 *  more than the wallet's approval. Remove it any time. */
function FundFromWallet({ app }: { app: SolApp }) {
  const list = app.info.funding ?? [];
  const tokens = Object.values(app.cfg.tokens).filter((t) => t.symbol === "USDC" || t.symbol === "cUSDC");
  const [form, setForm] = useState(false);
  const [sym, setSym] = useState(tokens[0]?.symbol ?? "USDC");
  const [from, setFrom] = useState<"login" | "solflare">("login");
  const [daily, setDaily] = useState("50");
  const [total, setTotal] = useState("500");
  const t = tokens.find((x) => x.symbol === sym) ?? tokens[0];
  const fmtU = (raw: string, d: number) => units(raw, d).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const fromLogin = (f: { sourceOwner: string | null }) => !f.sourceOwner || f.sourceOwner === app.owner.toBase58();
  const whoOf = (f: { sourceOwner: string | null }) => (fromLogin(f) ? "your login wallet" : `your Solflare (${shortSol(f.sourceOwner!)})`);
  // the token already has a source: setting another one replaces it (one wallet per token)
  const current = t ? list.find((f) => f.mint === t.mint) : undefined;
  const replaces = current ? { symbol: current.symbol, who: whoOf(current) } : null;
  return (
    <Set
      title="Fund from your own wallet"
      text="Keep your money in your own wallet (Phantom or Solflare). When an agent pays and the protected wallet doesn't have enough, Killswitch pulls just what's needed from your wallet, up to a daily limit you set here. Each agent's own caps still apply. Remove it any time."
    >
      {list.length > 0 && (
        <div className="group kvs">
          {list.map((f) => (
            <Kv key={f.mint} k={`${f.symbol} from ${whoOf(f)}`}>
              <p>
                up to {fmtU(f.maxPerPeriod, f.decimals)} {f.symbol} a day · used today {fmtU(f.usedThisPeriod, f.decimals)} · approved left {fmtU(f.approved, f.decimals)} · in your wallet {fmtU(f.sourceBalance, f.decimals)}
              </p>
              <Btn kind="ghost" size="sm" disabled={!!app.busy} onClick={() => app.removeFunding(f.symbol)}>Remove</Btn>
            </Kv>
          ))}
        </div>
      )}
      {form && t ? (
        <>
          <div className="group kvs">
            <Kv k="From">
              <Seg label="From" value={from} onChange={setFrom} options={[{ id: "login", label: "Your login wallet" }, { id: "solflare", label: "Solflare" }]} />
            </Kv>
            <Kv k="Token">
              <Seg label="Token" value={sym} onChange={setSym} options={tokens.map((x) => ({ id: x.symbol, label: x.symbol }))} />
            </Kv>
            <Kv k="Most per day">
              <span>
                <input type="text" inputMode="decimal" value={daily} onChange={(e) => setDaily(e.target.value.replace(/[^0-9.]/g, ""))} style={{ width: "8em" }} aria-label="Most per day" /> {sym}
              </span>
            </Kv>
            <Kv k="Total approved">
              <span>
                <input type="text" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value.replace(/[^0-9.]/g, ""))} style={{ width: "8em" }} aria-label="Total approved" /> {sym}
              </span>
            </Kv>
          </div>
          {from === "solflare" && (
            <p className="fine">
              Solflare is a second wallet of yours, like Coinbase next to MetaMask on Base. Solflare signs first (approving its own account), then your login
              wallet confirms. Set Solflare to Devnet first.
            </p>
          )}
          <p className="fine">"Total approved" is the most that can ever be taken from that wallet for this, across all days. Approve more again later if it runs out.</p>
          {replaces && (
            <p className="fine">
              <b>This replaces</b> your current {replaces.symbol} source (from {replaces.who}): one wallet per token. Remove it first if you'd like its approval
              revoked too.
            </p>
          )}
          <div className="acts">
            <Btn kind="ink" size="sm" disabled={!!app.busy || !(Number(daily) > 0) || !(Number(total) > 0)} onClick={async () => { if (await app.setFunding(sym, daily, total, from)) setForm(false); }}>
              {from === "solflare" ? "Approve in Solflare" : "Approve in your wallet"}
            </Btn>
            <Btn kind="ghost" size="sm" onClick={() => setForm(false)}>Cancel</Btn>
          </div>
        </>
      ) : (
        <div className="acts">
          <Btn kind="grey" size="sm" disabled={!!app.busy} onClick={() => setForm(true)}>{list.length ? "Change or add" : "Fund from your wallet"}</Btn>
        </div>
      )}
    </Set>
  );
}

export function switchToBase() {
  localStorage.setItem("ks.network", "base");
  location.hash = "";
  location.reload();
}

export function SettingsPage({ app }: { app: SolApp }) {
  const { info, owner } = app;
  return (
    <div>
      <div className="page-h">
        <h1>Settings</h1>
      </div>
      <Set title="Wallets" text="The protected wallet holds what your agents may use. Your own wallet (Phantom or Solflare) is the master key.">
        <div className="group kvs">
          <Kv k="Protected wallet" mono={info.address} />
          <Kv k="Owner · your wallet" mono={owner.toBase58()} />
          <Kv k="Network">
            <p>Solana Devnet (test money)</p>
          </Kv>
        </div>
        <div className="acts">
          <Btn kind="grey" size="sm" onClick={() => app.ask({ k: "deposit" })}>Deposit</Btn>
          <Btn kind="grey" size="sm" disabled={!!app.busy} onClick={() => app.ask({ k: "withdraw" })}>Withdraw</Btn>
          <Btn kind="grey" size="sm" disabled={!!app.busy} onClick={app.createWallet}>
            <Icon name="plus" size={13} /> Create another wallet
          </Btn>
          <Btn kind="ghost" size="sm" onClick={app.disconnect}>Disconnect</Btn>
        </div>
      </Set>
      <FundFromWallet app={app} />
      <Set title="Guardian" text="It checks every agent payment before it happens. It can pause an agent or co-sign big payments. It can never spend your money or raise a limit.">
        <div className="group kvs">
          <Kv k="Guardian address" mono={info.guardian} />
          <Kv k="Bond"><GuardianBadge app={app} /></Kv>
          <Kv k="Checks">
            <p>Rules, simulation and AI review</p>
          </Kv>
          <Kv k="Watches the chain">
            <St s="ok">On: an agent key used around Killswitch is paused at once</St>
          </Kv>
        </div>
      </Set>
      <LossReports app={app} />
      <Set
        title="Connected AI apps"
        text="Assistants that use your wallet through a link (claude.ai, ChatGPT), each through its own agent with its own limits. Disconnecting cuts it off at once and destroys its key."
      >
        <div className="group kvs">
          <Kv k="Connector link (claude.ai, ChatGPT → Settings → Connectors → Add)" mono={SOL_MCP_URL} />
        </div>
        <Connections app={app} />
      </Set>
      <Set title="Network" text="Killswitch also runs on Base, with its own wallets and agents. Switching changes the network for this browser.">
        <div className="acts">
          <Btn kind="grey" size="sm" onClick={switchToBase}>Switch to Base</Btn>
        </div>
      </Set>
      <Set title="Appearance" text="Light by default. Dark, or follow the system, if you prefer.">
        <Seg
          label="Theme"
          value={app.theme}
          onChange={(t) => app.setTheme(t as Theme)}
          options={[
            { id: "light", label: "Light" },
            { id: "dark", label: "Dark" },
            { id: "system", label: "System" },
          ]}
        />
      </Set>
      <Set title="How you're protected" text="Three layers, each on its own.">
        <div className="layers">
          <Layer n={1} title="On-chain limits" text="Caps and expiry live in the Killswitch program on Solana. Nobody can bypass them, not even us." />
          <Layer n={2} title="Guardian" text="Checks every payment, holds unusual ones for you and pauses agents that misbehave." />
          <Layer n={3} title="Kill switch" text="One signature voids every agent's access at once." />
        </div>
      </Set>
    </div>
  );
}

type Connection = { id: string; client: string; agentId: string; createdAt: number; lastUsed: number | null };

function Connections({ app }: { app: SolApp }) {
  const [list, setList] = useState<Connection[] | null>(null);
  const [busy, setBusy] = useState("");
  const load = () =>
    api<{ connections: Connection[] }>(`/v1/sol/wallets/${app.wallet}/connections`)
      .then((r) => setList(r.connections))
      .catch(() => setList([]));
  useEffect(() => {
    load();
  }, [app.wallet]);
  const disconnect = async (x: Connection) => {
    setBusy(x.id);
    try {
      const signature = await app.signText(`Killswitch: disconnect ${x.client} (${x.id}) from Solana wallet ${app.wallet}`);
      await api(`/v1/sol/wallets/${app.wallet}/connections/${x.id}/revoke`, { method: "POST", body: JSON.stringify({ signature }) });
      toasts.show({ tone: "ok", title: "Disconnected", text: `${x.client} can no longer use your wallet. Its agent key is destroyed.` });
      load();
    } catch (e: any) {
      toasts.show({ tone: /reject|cancel/i.test(String(e?.message)) ? "off" : "bad", title: "Not disconnected", text: /reject|cancel/i.test(String(e?.message)) ? "You closed it in your wallet." : e.message });
    } finally {
      setBusy("");
    }
  };
  if (list === null) return <p className="muted">Loading…</p>;
  if (!list.length) return <p className="muted">No AI apps connected. Add the link above in claude.ai or ChatGPT to connect one.</p>;
  const label = (id: string) => app.info.agents.find((a) => a.id === id)?.label ?? "agent";
  return (
    <div className="group kvs">
      {list.map((x) => (
        <Kv key={x.id} k={`${x.client} · ${label(x.agentId)} · ${x.lastUsed ? `used ${ago(x.lastUsed)}` : "not used yet"}`}>
          <Btn kind="ghost" size="sm" busy={busy === x.id ? "Disconnecting" : null} disabled={!!busy} onClick={() => disconnect(x)}>
            Disconnect
          </Btn>
        </Kv>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ dialogs and drawers
export function Flows({ app, sheet, panel }: { app: SolApp; sheet: any; panel: any }) {
  const close = () => app.ask(null);
  const closePanel = () => app.open(null);
  return (
    <>
      <OpPanel app={app} open={panel?.k === "op"} id={panel?.k === "op" ? panel.id : null} onClose={closePanel} />
      <AgentPanel app={app} open={panel?.k === "agent"} id={panel?.k === "agent" ? panel.id : null} onClose={closePanel} />
      <NewAgent app={app} open={sheet?.k === "new"} onClose={close} />
      {/* an AI app signing in through the hosted connector: the same steps, for a new agent that app will use */}
      <NewAgent app={app} open={sheet?.k === "connectApp"} forApp={sheet?.k === "connectApp" ? sheet.req : null} onClose={() => sheet?.k === "connectApp" && app.declineApp(sheet.req)} />
      <Connect app={app} open={sheet?.k === "connect"} c={sheet?.k === "connect" ? sheet.c : null} onClose={() => { close(); app.go("agents"); }} />
      <Kill app={app} open={sheet?.k === "kill"} onClose={close} />
      <Approve app={app} open={sheet?.k === "approve"} op={sheet?.k === "approve" ? sheet.op : null} onClose={close} />
      <Remove app={app} open={sheet?.k === "remove"} a={sheet?.k === "remove" ? sheet.a : null} onClose={close} />
      <Resume app={app} open={sheet?.k === "resume"} a={sheet?.k === "resume" ? sheet.a : null} onClose={close} />
      <Deposit app={app} open={sheet?.k === "deposit"} onClose={close} />
      <Withdraw app={app} open={sheet?.k === "withdraw"} onClose={close} />
    </>
  );
}

function Head({ s, label, title, children }: { s: Tone; label: string; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="dialog-h">
      <St s={s}>{label}</St>
      <h2>{title}</h2>
      {children}
    </div>
  );
}

function TxLine({ app }: { app: SolApp }) {
  const p = app.pend;
  if (!p) return null;
  return (
    <div className={`txline ${p.stage}`} role="status" aria-live="polite">
      {p.stage === "work" ? <Px /> : <Sq s={p.stage === "failed" ? "bad" : "off"} />}
      <span>
        {p.stage === "work" ? (
          <>
            {p.step}
            {p.hash && <span className="mono"> · {shortSol(p.hash)}</span>}
          </>
        ) : (
          p.text
        )}
      </span>
    </div>
  );
}

const DAYS = [["1", "1 day"], ["7", "1 week"], ["30", "1 month"], ["90", "3 months"]];
const formFor = (k: AgentKind, label?: string): GrantForm => {
  const x = kindOf(k);
  return { kind: k, label: label ?? x.label, cap: x.cap, cosign: x.cosign, days: "7", solCap: "0.5" };
};

/** Add an agent, as on Base: what it does, its limits, review. An AI app connecting by link goes through the same. */
function NewAgent({ app, open, onClose, forApp: forAppNow = null }: { app: SolApp; open: boolean; onClose: () => void; forApp?: ConnectReq | null }) {
  const forApp = useLatest(forAppNow);
  const [step, setStep] = useState(1);
  const [f, setF] = useState<GrantForm>(formFor("payments"));
  const [picked, setPicked] = useState<AgentKind | null>(null);
  const kinds = KINDS.filter((k) => !k.swaps || !!app.cfg.dex);
  useEffect(() => {
    if (open) {
      setStep(1);
      if (forAppNow) {
        setF({ ...formFor("api", forAppNow.client.slice(0, 32)), cap: "10", cosign: "5", days: "30" });
        setPicked("api");
      } else {
        setF(formFor("payments"));
        setPicked(null);
      }
    }
  }, [open]);
  const t = kindOf(f.kind);
  const pick = (id: AgentKind) => {
    setPicked(id);
    if (id !== picked) setF(forApp ? { ...formFor(id, f.label), cap: f.cap, cosign: f.cosign, days: f.days } : formFor(id));
  };
  const sym = app.usdc.symbol;
  const valid = !!f.label.trim() && f.label.length <= 32 && Number(f.cap) > 0 && Number(f.cosign) >= 0 && Number(f.days) > 0 && (f.kind !== "trader" || Number(f.solCap) >= 0);
  const busy = app.busy?.startsWith("Granting") ? "Waiting for signature" : null;
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} wide label={forApp ? `Connect ${forApp.client}` : "Add an agent"}>
      <Steps n={step} labels={["What it does", "Limits", "Review"]} />
      {step === 1 && (
        <>
          {forApp ? (
            <Head s="hold" label="AI app wants access" title={<>Connect “{forApp.client}” to your wallet?</>}>
              <p>
                {forApp.client} ({forApp.redirectHost}) asks to use your wallet on Solana. It gets its own agent, with the limits
                you set here, and nothing more. Not you? Decline.
              </p>
            </Head>
          ) : (
            <Head s="ok" label="New agent" title="What should this agent do?">
              <p>Pick a starting point. You set the limits next.</p>
            </Head>
          )}
          <div className="tpls" role="radiogroup" aria-label="Kind of agent">
            {kinds.map((x) => {
              const on = picked === x.id;
              return (
                <button
                  key={x.id} type="button" role="radio" aria-checked={on} className={`tpl ${on ? "on" : ""}`}
                  onClick={() => pick(x.id)} onDoubleClick={() => { pick(x.id); setStep(2); }}
                >
                  <span className="tpl-h">
                    <Icon name={x.icon} size={20} />
                    <Sq s={on ? "wait" : "off"} />
                  </span>
                  <b>{x.title}</b>
                  <span>{x.blurb}</span>
                </button>
              );
            })}
          </div>
          <div className="dialog-f">
            <Btn kind="ghost" className="l" onClick={onClose}>{forApp ? "Decline" : "Cancel"}</Btn>
            <Btn kind="ink" arrow="→" disabled={!picked} onClick={() => setStep(2)}>Continue</Btn>
          </div>
        </>
      )}
      {step === 2 && (
        <>
          <Head s="ok" label={t.title} title="Set the limits">
            <p>The Killswitch program on Solana enforces these. The agent can't change them.</p>
          </Head>
          <label className="field">
            <span className="lbl">Name</span>
            <span className="input">
              <input value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} maxLength={32} autoFocus />
            </span>
          </label>
          <div className="field">
            <span className="lbl">{f.kind === "autobuy" ? "Most it can spend on buys per day" : f.kind === "trader" ? "Most USDC it can trade per day" : "Most it can spend per day"}</span>
            <div className="presets">
              <Seg
                label="Daily cap"
                value={t.caps.includes(f.cap) ? f.cap : null}
                onChange={(c) => setF({ ...f, cap: c, cosign: String(Math.min(Number(f.cosign || c), Number(c))) })}
                options={t.caps.map((c) => ({ id: c, label: `$${c}` }))}
              />
              <span className="input">
                <span className="affix">$</span>
                <input value={f.cap} onChange={(e) => setF({ ...f, cap: e.target.value })} inputMode="decimal" aria-label={`Custom daily cap in ${sym}`} />
                <span className="affix">{sym}</span>
              </span>
            </div>
          </div>
          <label className="field">
            <span className="lbl">Extra guardian check for single {t.swaps ? "swaps" : "payments"} over</span>
            <span className="input">
              <span className="affix">$</span>
              <input value={f.cosign} onChange={(e) => setF({ ...f, cosign: e.target.value })} inputMode="decimal" />
              <span className="affix">{sym}</span>
            </span>
            {Number(f.cosign) > Number(f.cap) && Number(f.cap) > 0 && <span className="field-note">That is above the daily cap, so the extra check never comes into play.</span>}
          </label>
          {f.kind === "trader" && (
            <label className="field">
              <span className="lbl">Most SOL it can sell per day</span>
              <span className="input">
                <input value={f.solCap} onChange={(e) => setF({ ...f, solCap: e.target.value })} inputMode="decimal" />
                <span className="affix">SOL</span>
              </span>
            </label>
          )}
          <div className="field">
            <span className="lbl">Access ends after</span>
            <Seg full label="Access ends after" value={f.days} onChange={(d) => setF({ ...f, days: d })} options={DAYS.map(([d, l]) => ({ id: d, label: l }))} />
          </div>
          <div className="dialog-f">
            <Btn kind="ghost" className="l" onClick={() => setStep(1)}>Back</Btn>
            <Btn kind="ink" arrow="→" disabled={!valid} onClick={() => setStep(3)}>Review</Btn>
          </div>
        </>
      )}
      {step === 3 && (
        <>
          <Head s="ok" label="Review" title={<>Review “{f.label}”</>} />
          <div className="can">
            <div>
              <span className="lbl">It can</span>
              {t.can.map((c) => <p key={c}><Sq />{c}</p>)}
              <p>
                <Sq />
                <span>
                  {t.swaps ? "Use" : "Spend"} up to <b>${f.cap} {sym}</b> a day{f.kind === "trader" ? <> and sell up to <b>{f.solCap} SOL</b></> : null}
                </span>
              </p>
              <p>
                <Sq />
                <span>Keep working for <b>{DAYS.find((d) => d[0] === f.days)?.[1]}</b></span>
              </p>
            </div>
            <div>
              <span className="lbl">It can't</span>
              {t.cant.map((c) => <p key={c}><Sq s="bad" />{c}</p>)}
              <p><Sq s="bad" />Go over the daily limit, even if hacked</p>
              <p><Sq s="bad" />Change its own limits or touch your master key</p>
            </div>
          </div>
          <div className="note">
            <Sq s="hold" />
            <span>
              Single {t.swaps ? "swaps" : "payments"} over ${f.cosign} get an extra guardian check. Unusual ones wait for your approval.
              {t.swaps ? " Every swap is measured on-chain: it can't spend more than it asked or get less than its minimum." : ""}
            </span>
          </div>
          {forApp && (
            <div className="note">
              <Sq />
              <span>
                The agent's key is made and kept encrypted by Killswitch; {forApp.client} never sees it. Disconnect it any time in
                Settings, or stop it with the kill switch.
              </span>
            </div>
          )}
          <TxLine app={app} />
          <div className="dialog-f">
            <Btn kind="ghost" className="l" disabled={!!busy} onClick={() => setStep(2)}>Back</Btn>
            <Btn kind="ink" arrow="→" busy={busy} disabled={!!app.busy} onClick={() => (forApp ? app.grantForApp(forApp, f) : app.grant(f))}>
              {forApp ? <>Sign &amp; connect {forApp.client}</> : <>Sign &amp; create agent</>}
            </Btn>
          </div>
          <p className="fine">
            {forApp
              ? <>You sign twice with your wallet on Solana Devnet: once to create the agent, once to let {forApp.client} use it.</>
              : <>You sign once with your wallet on Solana Devnet.</>}
          </p>
        </>
      )}
    </Dialog>
  );
}

type Tab = "code" | "desktop" | "cursor" | "vscode" | "codex" | "other" | "claudeai" | "chatgpt" | "agentkit" | "eliza" | "sdk";
type Group = "apps" | "web" | "frameworks" | "sdk";
/** Where an agent can run, as on Base: a row of kinds, then the app within the kind. */
const GROUPS: { id: Group; label: string; pick: string; apps: { id: Tab; label: string }[] }[] = [
  {
    id: "apps", label: "Desktop apps", pick: "App",
    apps: [
      { id: "code", label: "Claude Code" }, { id: "desktop", label: "Claude Desktop" }, { id: "cursor", label: "Cursor" },
      { id: "vscode", label: "VS Code" }, { id: "codex", label: "Codex" }, { id: "other", label: "Other MCP app" },
    ],
  },
  { id: "web", label: "Web chat", pick: "Chat app", apps: [{ id: "claudeai", label: "claude.ai" }, { id: "chatgpt", label: "ChatGPT" }] },
  { id: "frameworks", label: "Frameworks", pick: "Framework", apps: [{ id: "agentkit", label: "Coinbase AgentKit" }, { id: "eliza", label: "ElizaOS" }] },
  { id: "sdk", label: "SDK", pick: "", apps: [{ id: "sdk", label: "Killswitch SDK" }] },
];
const groupOf = (t: Tab) => GROUPS.find((g) => g.apps.some((a) => a.id === t))!;

function Connect({ app, open, c: cNow, onClose }: { app: SolApp; open: boolean; c: { label: string; agentId: string; key: string; kind?: AgentKind } | null; onClose: () => void }) {
  const c = useLatest(cNow);
  const [tab, setTab] = useState<Tab>("code");
  const [reveal, setReveal] = useState(false);
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (open) {
      setTab("code");
      setReveal(false);
    }
  }, [open]);
  if (!c) return null;
  const relay = location.origin;
  const isWin = /Windows/i.test(navigator.userAgent);
  const slug = c.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "") || "agent";
  const name = `killswitch-sol-${slug}-${c.agentId.slice(0, 4)}`;
  const env = (k: string): [string, string][] => [["KS_CHAIN", "solana"], ["KS_RELAY", relay], ["KS_SOL_WALLET", app.wallet], ["KS_SOL_AGENT_ID", c.agentId], ["KS_SOL_SESSION_KEY", k]];
  const envObj = (k: string) => Object.fromEntries(env(k));
  const npx = ["-y", "killswitch-wallet-mcp@latest"];
  const stdio = isWin ? { command: "cmd", args: ["/c", "npx", ...npx] } : { command: "npx", args: npx };
  const plain = { command: "npx", args: npx };
  const snippets: Record<Tab, (k: string) => string> = {
    claudeai: () => SOL_MCP_URL,
    chatgpt: () => SOL_MCP_URL,
    code: (k) =>
      `${["user", "local"].map((s) => `claude mcp remove ${name} --scope ${s} ${isWin ? "2>$null" : "2>/dev/null"}`).join("; ")}; claude mcp add ${name} --scope user ${env(k).map(([n, v]) => `-e ${n}=${v}`).join(" ")} -- ${isWin ? "cmd /c npx" : "npx"} ${npx.join(" ")}; claude "check my wallet with ${name}"`,
    desktop: (k) => JSON.stringify({ mcpServers: { [name]: { ...stdio, env: envObj(k) } } }, null, 2),
    cursor: (k) => JSON.stringify({ mcpServers: { [name]: { ...plain, env: envObj(k) } } }, null, 2),
    vscode: (k) => JSON.stringify({ servers: { [name]: { type: "stdio", ...plain, env: envObj(k) } } }, null, 2),
    codex: (k) => `codex mcp add ${name} ${env(k).map(([n, v]) => `--env ${n}=${v}`).join(" ")} -- npx ${npx.join(" ")}`,
    other: (k) => JSON.stringify({ mcpServers: { [name]: { ...plain, env: envObj(k) } } }, null, 2),
    eliza: (k) =>
      [
        "# 1. Install, in your Eliza project folder",
        "bun add killswitch-eliza-solana            # or: npm install killswitch-eliza-solana",
        "",
        "# 2. Add these 4 lines to your project's .env",
        ...env(k).slice(1).map(([n, v]) => `${n}=${v}`),
        "",
        "# 3. Turn the plugin on: in src/character.ts, inside plugins: [ … ], add",
        "'killswitch-eliza-solana',",
        "",
        "# 4. Start, in the project folder, and ask it: \"check my wallet\"",
        "elizaos start",
      ].join(String.fromCharCode(10)),
    agentkit: (k) =>
      [
        "# 1. Install, in your project folder",
        "#    new project, first:  npm init -y",
        "#                         npm pkg set type=module",
        "npm install killswitch-agentkit @coinbase/agentkit zod@3",
        "",
        "# 2. Save these 4 lines as .env",
        ...env(k).slice(1).map(([n, v]) => `${n}=${v}`),
        "",
        "# 3. Save this as agent.mjs",
        'import { AgentKit } from "@coinbase/agentkit";',
        'import { killswitchSolanaActionProvider, killswitchSolanaConfigFromEnv, killswitchSolanaWalletProvider } from "killswitch-agentkit";',
        "",
        "const ks = killswitchSolanaConfigFromEnv();",
        "const agentkit = await AgentKit.from({",
        "  walletProvider: await killswitchSolanaWalletProvider(ks),",
        "  actionProviders: [killswitchSolanaActionProvider(ks)],",
        "});",
        "const actions = agentkit.getActions(); // give these to your AI model as tools",
        "",
        "// check the setup: prints this agent's status and limits (nothing is spent)",
        "const run = (name, args) => actions.find((a) => a.name === name).invoke(args);",
        'console.log(await run("wallet_status", {}));',
        "",
        "// your AI spends: pass `actions` to your agent as tools (LangChain: getLangChainTools(agentkit),",
        "// Vercel AI SDK: getVercelAITools(agentkit)); it calls them when the user asks.",
        c.kind === "trader" || c.kind === "autobuy"
          ? '// manual test swap, remove the // to run: console.log(await run("wallet_swap", { sell: "USDC", buy: "SOL", amount: "1", reason: "test swap" }));'
          : `// manual test payment, remove the // to run: console.log(await run("wallet_send", { token: "USDC", to: "${app.owner.toBase58()}", amount: "1", reason: "test payment" }));`,
        "",
        "# 4. Run it",
        "node --env-file=.env agent.mjs",
      ].join(String.fromCharCode(10)),
    sdk: (k) =>
      [
        ...env(k).slice(1).map(([n, v]) => `${n}=${v}`),
        "",
        "// createKillswitchSolanaAgent (packages/sdk/solana.ts)",
        "const agent = createKillswitchSolanaAgent({",
        "  relayUrl: process.env.KS_RELAY, wallet: process.env.KS_SOL_WALLET,",
        "  agentId: process.env.KS_SOL_AGENT_ID, sessionKey: process.env.KS_SOL_SESSION_KEY,",
        "});",
        'await agent.transfer("USDC", "<recipient address>", "1", "why you are paying");',
      ].join("\n"),
  };
  const help: Record<Tab, string> = {
    claudeai: "claude.ai → Settings → Connectors → Add custom connector, paste this link and keep “Sign in now” and “Register automatically”. You approve it in this app with your wallet, and claude.ai gets its own agent with the limits you choose then, so this agent's key isn't used. Custom connectors may need a paid Claude plan.",
    chatgpt: "ChatGPT → Settings → Connectors (developer mode) → add this link. You approve it in this app with your wallet, and ChatGPT gets its own agent with the limits you choose then, so this agent's key isn't used. Custom connectors may need a paid ChatGPT plan.",
    code: "One line: paste it in your terminal. It adds this agent under its own name and opens Claude on your wallet's status.",
    desktop: "Paste into Claude Desktop → Settings → Developer → Edit config, save, then quit and reopen Claude. Ask: “check my wallet”.",
    cursor: "Paste the JSON into ~/.cursor/mcp.json, then ask: “check my wallet”.",
    vscode: "Paste the JSON into .vscode/mcp.json (GitHub Copilot agent mode), then ask: “check my wallet”.",
    codex: "One line: paste it in your terminal, then start codex and ask: “check my wallet”.",
    other: "For any other app that supports MCP: add this server to its MCP settings.",
    eliza: "ElizaOS (v1 and v2): install the plugin, put these values in your project's .env and add the plugin to your character (a JSON character: \"killswitch-eliza-solana\" in its plugins, the values in settings.secrets). Your agent gets KILLSWITCH_WALLET_STATUS, KILLSWITCH_SEND, KILLSWITCH_SWAP and KILLSWITCH_PAY_X402, and knows its limits before it replies.",
    agentkit: "Coinbase AgentKit: four steps, ready to run. It prints your wallet's status (nothing is spent). Then give the actions to your AI as tools (LangChain, Vercel AI SDK, any model) and it pays or swaps when you ask. Already have an AgentKit agent? Add the .env lines, killswitchSolanaWalletProvider and killswitchSolanaActionProvider to it. Your agent gets wallet_status, wallet_send, wallet_swap and wallet_pay_x402, each inside this agent's limits.",
    sdk: "Put these in your agent's environment and pay with agent.transfer(). The agent never needs SOL: the relay pays the network fee.",
  };
  const label: Record<Tab, string> = {
    code: "Terminal", desktop: "claude_desktop_config.json", cursor: "mcp.json", vscode: ".vscode/mcp.json", codex: "Terminal",
    other: "MCP config", claudeai: "Connector link", chatgpt: "Connector link", agentkit: "Environment + agent.mjs",
    eliza: "Terminal + .env + character", sdk: "Environment",
  };
  const group = groupOf(tab);
  const byLink = group.id === "web";
  const masked = "•".repeat(20) + c.key.slice(-4);
  const copy = () => {
    navigator.clipboard.writeText(snippets[tab](c.key));
    setCopied(tab);
    setTimeout(() => setCopied(""), 1500);
  };
  return (
    <Dialog open={open} wide label="Connect your agent">
      <Head s="ok" label="Agent ready" title={<>“{c.label}” is ready</>}>
        <p>Now connect it to your AI.</p>
      </Head>
      <Seg
        full
        label="Where your AI runs"
        value={group.id}
        onChange={(g) => setTab(GROUPS.find((x) => x.id === g)!.apps[0].id)}
        options={GROUPS.map((g) => ({ id: g.id, label: g.label }))}
      />
      {group.apps.length > 1 && (
        <label className="field">
          <span className="lbl">{group.pick}</span>
          <select className="select" value={tab} onChange={(e) => setTab(e.target.value as Tab)} aria-label={group.pick}>
            {group.apps.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </label>
      )}
      <p className="fine">{help[tab]}</p>
      <p className="fine">
        {byLink ? "It" : "Your AI"} gets <code>wallet_status</code>, <code>wallet_send</code>, <code>wallet_swap</code> and <code>wallet_pay_x402</code>, which
        pays x402 paid APIs per request. Each stays inside the{" "}
        {byLink ? "limits you approve" : "limits you just set"}: it can only do what this agent's kind allows.
      </p>
      <div className="code">
        <div className="code-h">
          <span className="lbl">{label[tab]}</span>
          <span className="acts">
            {!byLink && (
              <Btn kind="ghost" size="sm" onClick={() => setReveal(!reveal)}>
                <Icon name="eye" size={14} /> {reveal ? "Hide key" : "Show key"}
              </Btn>
            )}
            <Btn kind="ghost" size="sm" onClick={copy}>
              <Icon name={copied === tab ? "check" : "copy"} size={14} /> {copied === tab ? "Copied" : "Copy"}
            </Btn>
          </span>
        </div>
        <pre>{snippets[tab](reveal ? c.key : masked)}</pre>
      </div>
      <div className="note red">
        <Sq s="bad" />
        <span>The agent key is shown only once. It can only act inside the limits you set, but keep it private. Lost it? Remove the agent and add a new one.</span>
      </div>
      <div className="dialog-f">
        <Btn kind="ink" arrow="→" onClick={onClose}>Done</Btn>
      </div>
    </Dialog>
  );
}

function Kill({ app, open, onClose }: { app: SolApp; open: boolean; onClose: () => void }) {
  const live = app.info.agents.filter((a) => a.exists && !a.killed);
  const shown = useLatest(open ? live : null) ?? [];
  const busy = app.busy === "Stopping every agent" ? "Stopping every agent" : null;
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} confirm label="Stop all agents">
      <Head s="bad" label="Emergency stop" title="Stop all agents?">
        <p>Every agent loses access immediately, in one signature. Your funds stay in your protected wallet, and only you can move them.</p>
      </Head>
      <div className="plain">
        {shown.map((a) => (
          <div key={a.id}>
            <Sq />
            {a.label}
            <span className="r st bad">Will stop</span>
          </div>
        ))}
      </div>
      <p className="fine">This can't be undone for these agents. You can add new ones afterwards.</p>
      <TxLine app={app} />
      <div className="dialog-f">
        <Btn kind="ghost" className="l" disabled={!!busy} onClick={onClose}>Cancel</Btn>
        <HoldButton busy={busy} disabled={!!app.busy || shown.length === 0} onDone={() => app.killAll().then(onClose)}>
          Hold to stop {shown.length > 1 ? `all ${shown.length}` : "it"}
        </HoldButton>
      </div>
    </Dialog>
  );
}

function Approve({ app, open, op: opNow, onClose }: { app: SolApp; open: boolean; op: SolOp | null; onClose: () => void }) {
  const op = useLatest(opNow);
  const busy = op && app.busy === `decide-${op.id}` ? "Approving" : null;
  if (!op) return null;
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} label="Approve this payment">
      <Head s="wait" label={`${op.label} · ${ago(op.created_at)}`} title={opWhat(op, app.usdc)}>
        <p>The guardian held this for you because:</p>
      </Head>
      <div className="plain">
        {op.reasons.map((r, i) => (
          <div key={i}>
            <Sq s="hold" />
            {r}
          </div>
        ))}
      </div>
      {op.intent && (
        <div className="said">
          <span className="lbl">Agent said</span>
          <q>{op.intent}</q>
        </div>
      )}
      <div className="note red">
        <Sq s="bad" />
        <span>Approving sends this from your protected wallet. Once it is on chain it can't be taken back. If the agent's reason doesn't match what it asks for, deny it.</span>
      </div>
      <TxLine app={app} />
      <div className="dialog-f">
        <Btn kind="ghost" className="l" disabled={!!busy} onClick={onClose}>Cancel</Btn>
        <Btn kind="ink" arrow="→" busy={busy} disabled={!!app.busy} onClick={() => app.decide(op, true).then((ok) => ok && onClose())}>
          Sign &amp; approve
        </Btn>
      </div>
    </Dialog>
  );
}

function Remove({ app, open, a: aNow, onClose }: { app: SolApp; open: boolean; a: SolAgent | null; onClose: () => void }) {
  const a = useLatest(aNow);
  const busy = a && app.busy === `Removing ${a.label}` ? "Removing" : null;
  if (!a) return null;
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} confirm label="Remove this agent">
      <Head s="bad" label="Remove agent" title={<>Remove {a.label}?</>}>
        <p>Its key stops working at once. Its history stays in Activity. To use it again, add a new agent and connect it again.</p>
      </Head>
      <TxLine app={app} />
      <div className="dialog-f">
        <Btn kind="ghost" className="l" disabled={!!busy} onClick={onClose}>Cancel</Btn>
        <Btn kind="red" busy={busy} disabled={!!app.busy} onClick={() => app.agentTx("revoke", a).then((ok) => ok && onClose())}>
          Remove agent
        </Btn>
      </div>
    </Dialog>
  );
}

function Resume({ app, open, a: aNow, onClose }: { app: SolApp; open: boolean; a: SolAgent | null; onClose: () => void }) {
  const a = useLatest(aNow);
  const busy = a && app.busy === `Resuming ${a.label}` ? "Resuming" : null;
  if (!a) return null;
  const why = app.ops.filter((o) => o.agent_id === a.id && (o.status === "rejected" || o.source === "bypass")).slice(0, 2);
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} label="Resume this agent">
      <Head s="hold" label="Paused by the guardian" title={<>Resume {a.label}?</>}>
        <p>The guardian paused it after this:</p>
      </Head>
      <div className="plain">
        {why.map((o) => (
          <div key={o.id}>
            <Sq s="bad" />
            <span>
              {opWhat(o, app.usdc)} <span className="faint">· {ago(o.created_at)}</span>
            </span>
          </div>
        ))}
      </div>
      <div className="note red">
        <Sq s="hold" />
        <span>Resume it only if you know why it did that. It goes back to work inside the same limits. If its key may be stolen, remove it instead.</span>
      </div>
      <TxLine app={app} />
      <div className="dialog-f">
        <Btn kind="ghost" className="l" disabled={!!busy} onClick={onClose}>Cancel</Btn>
        <Btn kind="ink" arrow="→" busy={busy} disabled={!!app.busy} onClick={() => app.agentTx("unpause", a).then((ok) => ok && onClose())}>
          Resume agent
        </Btn>
      </div>
    </Dialog>
  );
}

function Deposit({ app, open, onClose }: { app: SolApp; open: boolean; onClose: () => void }) {
  const vault = vaultPda(new PublicKey(app.wallet)).toBase58();
  return (
    <Dialog open={open} onClose={onClose} label="Deposit">
      <Head s="ok" label="Deposit" title="Add funds to your protected wallet">
        <p>Send {Object.values(app.cfg.tokens).map((t) => t.symbol).join(" or ")} on Solana Devnet to this address. Move in only what your agents should be able to use.</p>
      </Head>
      {app.cfg.tokens.CUSDC && (
        <p className="fine">
          x402 paid sites charge cUSDC (Circle's test USDC): get it free at{" "}
          <a href="https://faucet.circle.com" target="_blank" rel="noopener">faucet.circle.com</a> (USDC, Solana Devnet) and send it here.
          Pay-per-use agents can spend it, up to their daily cap.
        </p>
      )}
      <div className="code">
        <div className="code-h">
          <span className="lbl">Protected wallet address</span>
          <Copy text={vault} label="Copy address" />
        </div>
        <pre style={{ fontSize: 14 }}>{vault}</pre>
      </div>
      {app.usdc.faucet && (
        <div className="note">
          <Sq s="ok" />
          <span>On the test network you can add test {app.usdc.symbol} instead, which has no value.</span>
        </div>
      )}
      <div className="dialog-f">
        {app.usdc.faucet && (
          <Btn kind="grey" className="l" busy={app.busy === "Adding test USDC" ? "Adding" : null} disabled={!!app.busy} onClick={app.faucet}>
            <Icon name="plus" size={14} /> Add 1,000 test {app.usdc.symbol}
          </Btn>
        )}
        <Btn kind="ink" onClick={onClose}>Done</Btn>
      </div>
    </Dialog>
  );
}

function Withdraw({ app, open, onClose }: { app: SolApp; open: boolean; onClose: () => void }) {
  const held = Object.values(app.cfg.tokens).filter((t) => BigInt(app.info.balances[t.symbol] ?? "0") > 0n);
  const [sym, setSym] = useState(app.usdc.symbol);
  const [amount, setAmount] = useState("");
  useEffect(() => {
    if (open) {
      setAmount("");
      setSym(held.find((t) => t.symbol === app.usdc.symbol)?.symbol ?? held[0]?.symbol ?? app.usdc.symbol);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const dec = (app.cfg.tokens[sym] ?? app.usdc).decimals;
  const have = units(app.info.balances[sym] ?? "0", dec);
  const n = Number(amount);
  const ok = /^\d*\.?\d*$/.test(amount) && n > 0 && n <= have && (amount.split(".")[1]?.length ?? 0) <= dec;
  const busy = app.busy?.startsWith("Moving") ? "Waiting for signature" : null;
  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} label="Withdraw">
      <Head s="ok" label="Withdraw" title="Move funds back to your wallet">
        <p>
          Straight from the protected wallet to your own wallet, <span className="mono">{shortSol(app.owner.toBase58())}</span>. Agents can't do this. Only you can.
        </p>
      </Head>
      {have <= 0 ? (
        <div className="note">
          <Sq s="off" />
          <span>The protected wallet is empty.</span>
        </div>
      ) : (
        <>
        {held.length > 1 && (
          <div className="field">
            <span className="lbl">Token</span>
            <div>
              <Seg label="Token" value={sym} onChange={(x) => { setSym(x); setAmount(""); }} options={held.map((t) => ({ id: t.symbol, label: t.symbol }))} />
            </div>
          </div>
        )}
        <label className="field">
          <span className="lbl">Amount</span>
          <span className="input">
            <input value={amount} onChange={(e) => setAmount(e.target.value.replace(",", "."))} inputMode="decimal" placeholder="0" autoFocus />
            <button type="button" className="link" onClick={() => setAmount(String(have))}>Max</button>
            <span className="affix">{sym}</span>
          </span>
          <span className="field-note">
            {num(have, dec > 6 ? 6 : 2)} {sym} in the protected wallet{n > have ? ". That is more than there is." : "."}
          </span>
        </label>
        </>
      )}
      <TxLine app={app} />
      <div className="dialog-f">
        <Btn kind="ghost" className="l" disabled={!!busy} onClick={onClose}>Cancel</Btn>
        <Btn kind="ink" arrow="→" busy={busy} disabled={!ok || !!app.busy} onClick={() => app.withdraw(sym, amount).then((d) => d && onClose())}>
          Sign &amp; withdraw
        </Btn>
      </div>
    </Dialog>
  );
}

/** A raw amount of a token (by mint), in whole units with its symbol. */
function tokenAmount(app: SolApp, mint: string | null | undefined, raw: string | null | undefined) {
  const t = Object.values(app.cfg.tokens).find((x) => x.mint === mint);
  if (!t || !raw) return "?";
  return `${num(units(raw, t.decimals), t.decimals > 6 ? 6 : 2)} ${t.symbol}`;
}

function TxLink({ hash }: { hash: string }) {
  return (
    <span className="hash">
      {shortSol(hash)}
      <Copy text={hash} label="Copy transaction signature" />
      <a className="icon-btn" href={SOL_EXPLORER("tx", hash)} target="_blank" rel="noopener noreferrer" aria-label="Open in the Solana explorer">
        <Icon name="external" size={15} />
      </a>
    </span>
  );
}

function OpPanel({ app, open, id, onClose }: { app: SolApp; open: boolean; id: string | null; onClose: () => void }) {
  const live = id ? app.ops.find((o) => o.id === id) ?? null : null;
  const op = useLatest(live);
  useNow(30000);
  const [label, tone] = op ? stateOf(op) : ["", "off" as Tone];
  const isHeld = op?.status === "held";
  return (
    <Drawer
      open={open && !!op}
      onClose={onClose}
      label="Operation"
      head={op && <St s={tone}>{label}</St>}
      foot={
        isHeld && op ? (
          <>
            <Btn kind="grey" disabled={!!app.busy} busy={app.busy === `decide-${op.id}` ? "Working" : null} onClick={() => app.decide(op, false)}>Deny</Btn>
            <Btn kind="ink" arrow="→" disabled={!!app.busy || !!cantApprove(app, op)} title={cantApprove(app, op) ?? undefined} onClick={() => app.ask({ k: "approve", op })}>Approve</Btn>
          </>
        ) : undefined
      }
    >
      {op && <OpStory app={app} op={op} />}
      {op && op.source !== "bypass" && <ReportLoss app={app} op={op} />}
    </Drawer>
  );
}

function OpStory({ app, op }: { app: SolApp; op: SolOp }) {
  const what = opWhat(op, app.usdc);
  const swap = op.kind === "swap";
  const sellTok = Object.values(app.cfg.tokens).find((t) => t.mint === op.mint);
  // what the agent asked for (a swap's summary changes to what it got once it is done)
  const asked = swap
    ? `swap ${sellTok ? tokenAmount(app, op.mint, op.amount) : "?"} for at least ${tokenAmount(app, op.out_mint, op.min_out)}`
    : what.charAt(0).toLowerCase() + what.slice(1);
  const bypass = op.source === "bypass";
  const approved = op.reasons.includes("approved by owner");
  const denied = op.status === "denied";
  const blocked = op.status === "blocked";
  const reasons = op.reasons.filter((r) => r !== "approved by owner" && r !== "denied by owner");
  const scoreTone: Tone = blocked || op.status === "rejected" ? "bad" : op.score >= 30 || reasons.length ? "hold" : "ok";
  const steps: { s: Tone; t: string; body: ReactNode }[] = [];
  steps.push({
    s: bypass ? "hold" : "ok",
    t: `Asked · ${when(op.created_at)}`,
    body: (
      <>
        <p>
          {bypass ? <>Signed with {op.label}'s key and sent straight to Solana, around Killswitch.</> : <><b>{op.label}</b> asked to {asked}.</>}
        </p>
        {op.intent ? (
          <div className="said">
            <span className="lbl">Agent said</span>
            <q>{op.intent}</q>
          </div>
        ) : !bypass ? (
          <p className="muted">It gave no reason.</p>
        ) : null}
      </>
    ),
  });
  steps.push({
    s: scoreTone,
    t: blocked ? "Checked on-chain" : bypass ? "Reviewed after the fact" : "Checked by the guardian",
    body: (
      <>
        <p>
          {blocked
            ? "The Killswitch program would refuse it, so it was never sent."
            : reasons.length
              ? `${plural(reasons.length, "thing")} stood out${op.score ? `, ${op.score} points of risk` : ""}:`
              : "Nothing unusual. Inside the limits."}
        </p>
        {reasons.length > 0 && <ul>{reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>}
      </>
    ),
  });
  if (op.llm) {
    const v = op.llm.verdict;
    steps.push({
      s: v === "allow" ? "ok" : v === "reject" ? "bad" : "hold",
      t: `AI review · ${v} · ${Math.round(op.llm.confidence * 100)}% sure`,
      body: <ul>{op.llm.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>,
    });
  }
  if (op.status === "held" || denied || approved) {
    steps.push({
      s: op.status === "held" ? "wait" : denied ? "off" : "ok",
      t: op.status === "held" ? "Waiting for you" : denied ? "You denied it" : "You approved it",
      body: <p>{op.status === "held" ? "Nothing moves until you approve or deny it." : denied ? "Nothing was sent." : "Your signature let it through."}</p>,
    });
  }
  if (op.status === "confirmed") {
    steps.push({
      s: "ok",
      t: `Sent${op.cosigned ? " · co-signed by the guardian" : ""}`,
      body: (
        <>
          <p>{swap && op.got ? `Swapped: got ${tokenAmount(app, op.out_mint, op.got)}, inside the agent's limits.` : "It went through, inside the agent's limits."}</p>
          {op.tx && <TxLink hash={op.tx} />}
        </>
      ),
    });
  } else if (op.status === "failed") {
    steps.push({ s: "bad", t: "Not sent", body: <p>{op.error ?? "The transaction didn't go through."}</p> });
  } else if (blocked) {
    steps.push({ s: "bad", t: "Blocked", body: <p>Nothing moved.</p> });
  } else if (op.status === "rejected") {
    steps.push({
      s: "bad",
      t: "Stopped · agent paused",
      body: <><p>{bypass ? "It had already gone through on-chain inside the limits; the guardian paused the agent straight after." : "Nothing moved. The guardian paused the agent; only you can resume it."}</p>{bypass && op.tx && <TxLink hash={op.tx} />}</>,
    });
  } else if (op.status === "pending") {
    steps.push({ s: "wait", t: "Checking", body: <p>The guardian is looking at it now.</p> });
  }
  const bypassTx = bypass ? op.id.replace(/^bypass-/, "") : null;
  return (
    <>
      <div className="blk">
        <span className="lbl">{op.label} · {ago(op.created_at)}</span>
        <h2>{what}</h2>
      </div>
      <div className="blk">
        <span className="lbl">What happened</span>
        <ol className="tl">
          {steps.map((s, i) => (
            <li key={i}>
              <Sq s={s.s} />
              <div className="tl-b">
                <span className={`st ${s.s}`}>{s.t}</span>
                {s.body}
              </div>
            </li>
          ))}
        </ol>
      </div>
      <div className="blk">
        <span className="lbl">Details</span>
        <div className="group kvs">
          <Kv k="Agent">
            <span className="mono" title={op.agent_id}>{op.label} · {op.agent_id.slice(0, 8)}</span>
          </Kv>
          {op.kind === "swap" ? (
            <Kv k="Swap">
              <p>
                {op.got ? `Got ${tokenAmount(app, op.out_mint, op.got)}` : `At least ${tokenAmount(app, op.out_mint, op.min_out)}`}
                {op.quote_out ? ` · market then: ${tokenAmount(app, op.out_mint, op.quote_out)}` : ""}
              </p>
            </Kv>
          ) : (
            <Kv k="Recipient" mono={op.recipient_owner ?? op.recipient} />
          )}
          <Kv k="Route">
            <p>{bypass ? "Outside Killswitch" : "Through the Killswitch relay"}</p>
          </Kv>
          {(op.tx ?? bypassTx) && <Kv k="Transaction" mono={(op.tx ?? bypassTx)!} />}
          <Kv k="Operation id" mono={op.id} />
        </div>
      </div>
    </>
  );
}

function AgentPanel({ app, open, id, onClose }: { app: SolApp; open: boolean; id: string | null; onClose: () => void }) {
  const live = id ? app.info.agents.find((a) => a.id === id) ?? null : null;
  const a = useLatest(live);
  useNow(30000);
  const [label, tone] = a ? agentStateOf(a) : ["", "off" as Tone];
  const gp = a ? app.guardianPaused(a) : false;
  const canAct = !!a && a.exists && !a.killed;
  return (
    <Drawer
      open={open && !!a}
      onClose={onClose}
      label="Agent"
      head={a && <St s={tone}>{gp ? "Paused by guardian" : label}</St>}
      foot={
        canAct && a ? (
          <>
            <Btn kind="ghost" className="danger-text l" disabled={!!app.busy} onClick={() => app.ask({ k: "remove", a })}>
              <Icon name="trash" size={15} /> Remove
            </Btn>
            {a.paused ? (
              <Btn kind="ink" arrow="→" disabled={!!app.busy} busy={app.busy === `Resuming ${a.label}` ? "Resuming" : null} onClick={() => (gp ? app.ask({ k: "resume", a }) : app.agentTx("unpause", a))}>
                Resume
              </Btn>
            ) : (
              <Btn kind="grey" disabled={!!app.busy} busy={app.busy === `Pausing ${a.label}` ? "Pausing" : null} onClick={() => app.agentTx("pause", a)}>
                <Icon name="pause" size={14} /> Pause
              </Btn>
            )}
          </>
        ) : undefined
      }
    >
      {a && <AgentStory app={app} a={a} />}
    </Drawer>
  );
}

function AgentStory({ app, a }: { app: SolApp; a: SolAgent }) {
  const mine = app.ops.filter((o) => o.agent_id === a.id);
  const live = a.exists && !a.killed;
  return (
    <>
      <div className="blk">
        <span className="lbl">{kindOf(a.kind).title}</span>
        <h2>{a.label}</h2>
      </div>
      {live && a.limits.length > 0 && (
        <div className="blk">
          <span className="lbl">Spent today</span>
          {a.limits.map((l) => {
            const used = units(l.used, l.decimals);
            const max = units(l.maxPerPeriod, l.decimals);
            const cos = units(l.cosignAbove, l.decimals);
            return (
              <div key={l.mint} className="blk" style={{ gap: 10 }}>
                <div className="sec-h">
                  <b className="num" style={{ fontSize: 22, fontWeight: 600, letterSpacing: "-0.03em" }}>
                    {num(used, 4)} <span className="muted" style={{ fontWeight: 500 }}>/ {num(max, 4)} {l.symbol}</span>
                  </b>
                  <span className="lbl">Resets in {until(l.resetsAt)}</span>
                </div>
                <Meter used={used} max={max} cos={cos} n={30} tall label={`${l.symbol} spent today`} />
                {cos < max && <span className="field-note">Single payments over {num(cos, 4)} {l.symbol} get an extra guardian check (the red line).</span>}
              </div>
            );
          })}
        </div>
      )}
      <div className="blk">
        <span className="lbl">Allowed</span>
        <div className="plain">
          {live ? (
            kindOf(a.kind).can.map((c) => (
              <div key={c}>
                <Sq />
                {c}
              </div>
            ))
          ) : (
            <div>
              <Sq s="off" />
              Nothing. {a.killed ? "The kill switch voided its permission." : "Its permission was removed."}
            </div>
          )}
          <div>
            <Sq s="bad" />
            Everything else
          </div>
        </div>
      </div>
      <div className="blk">
        <span className="lbl">Access</span>
        <div className="group kvs">
          {live && (
            <Kv k="Ends">
              <p>{a.expired ? "Expired" : `${when(a.validUntil)} · in ${until(a.validUntil)}`}</p>
            </Kv>
          )}
          <Kv k="Agent key (address)" mono={a.sessionKey} />
          <Kv k="Agent id" mono={a.id} />
        </div>
      </div>
      <div className="blk">
        <span className="lbl">Activity · {mine.length}</span>
        {mine.length === 0 ? (
          <p className="muted">Nothing yet. Its first action shows up here.</p>
        ) : (
          <div className="list">
            {mine.slice(0, 8).map((o) => <OpRow key={o.id} app={app} op={o} />)}
          </div>
        )}
      </div>
    </>
  );
}
