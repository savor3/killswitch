// The four pages and the first run. Home leads with where things stand and what needs you; Agents and Activity
// are lists you open into the detail drawer; Settings is grouped rows.
import { GuardianBadge, LossReports } from "./guardian";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPublicClient, encodeAbiParameters, encodeFunctionData, getAddress, http, keccak256, parseUnits, toHex, type Address, type Hex } from "viem";
import {
  COINBASE_SMART_WALLET_FACTORY, CoinbaseSmartWalletAbi, CoinbaseSmartWalletFactoryAbi, SPEND_PERMISSION_MANAGER, SpendPermissionManagerAbi, permissionToWire,
} from "../../../shared/spendPermission";
import { KillswitchAccountAbi, MockERC20Abi } from "../../../shared/abi";
import type { App } from "./App";
import { Aurora } from "./aurora";
import { Logo } from "./brand";
import { ConnectStep } from "./connect";
import { Btn, Copy, Empty, Identicon, Meter, Seg, Sq, St, Tween, toasts, useArrivals, useNow, type Tone } from "./kit";
import { HOME_URL, ago, api, chainOf, ownerName, short, type Agent, type Config, type Op, type Owner, type WalletInfo } from "./lib";
import {
  Icon, agentKind, agentState, balanceUsd, dayKey, dayLabel, decOf, exposureUsd, humanSummary, num, opState, opsCsv,
  plural, toNum, tpl, until, usd, type TemplateId,
} from "./ui";

// ------------------------------------------------------------------ shared rows
/** One operation: its square, what it was, who and when, then its state in words. */
export function OpRow({ app, op, mark }: { app: App; op: Op; mark?: "new" | "flash" }) {
  const [label, tone] = opState(op);
  return (
    <button type="button" className={`row op ${mark ?? ""} ${tone === "off" ? "dim" : ""}`} onClick={() => app.open({ k: "op", id: op.id })}>
      <Sq s={tone} />
      <span className="t">
        <b>{humanSummary(app.cfg, op.summary)}</b>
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

function spentToday(a: Agent) {
  const l = a.limits[0];
  return l ? { l, used: toNum(l.used, l.decimals), max: toNum(l.maxPerPeriod, l.decimals), cos: toNum(l.cosignAbove, l.decimals) } : null;
}

/** One agent in the full list: its name and kind, today's budget as squares, how long it has left, its state. */
export function AgentRow({ app, a, mark }: { app: App; a: Agent; mark?: "new" | "flash" }) {
  const [label, tone] = agentState(a);
  const live = a.exists && !a.killed;
  const s = spentToday(a);
  return (
    <button type="button" className={`row ag ${live ? "" : "gone"} ${mark ?? ""}`} onClick={() => app.open({ k: "agent", id: a.id })}>
      <span className="t">
        <b>{a.label}</b>
        <span className="lbl">{tpl(agentKind(a) as TemplateId).title}</span>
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

/** One agent on Home: a card with its state, today's budget and how long it has left. */
function AgentCard({ app, a, mark }: { app: App; a: Agent; mark?: "new" | "flash" }) {
  const [label, tone] = agentState(a);
  const s = spentToday(a);
  return (
    <button type="button" className={`ag-card ${mark ?? ""}`} onClick={() => app.open({ k: "agent", id: a.id })}>
      <span className="ag-card-h">
        <span>
          <b>{a.label}</b>
          <span className="lbl">{tpl(agentKind(a) as TemplateId).title}</span>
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

/** Why a held payment can no longer be approved, if it can't: its agent was paused, stopped or removed since. */
export function cantApprove(app: App, o: Op): string | null {
  const a = app.info.agents.find((x) => x.id.toLowerCase() === o.agent_id.toLowerCase());
  if (!a || !a.exists) return "This agent was removed, so the payment can't go through. Deny it to clear it.";
  if (a.killed) return "The kill switch stopped this agent, so the payment can't go through. Deny it to clear it.";
  if (a.paused) return "This agent is paused. Resume it on the Agents page to approve, or deny now.";
  return null;
}

/** A payment the guardian held for you: who asked and what, why it was held, what the agent said; deny here,
 *  approve after one more look. The blinking square sits beside who asked. */
export function Approval({ app, op }: { app: App; op: Op }) {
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
          <h3>{humanSummary(app.cfg, op.summary)}</h3>
        </div>
        <span className="lbl">{ago(op.created_at)}</span>
      </div>
      {op.reasons.length > 0 && (
        <div className="flags">
          {op.reasons.map((r, i) => (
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

function SecHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="sec-h">
      <h2>{title}</h2>
      {children && <div className="r">{children}</div>}
    </div>
  );
}

// ------------------------------------------------------------------ home
export function HomePage({ app }: { app: App }) {
  const { cfg, info, ops, prices, busy, held } = app;
  useNow(30000);
  const agents = info.agents.filter((a) => a.exists && !a.killed);
  const active = agents.filter((a) => a.active);
  const paused = agents.filter((a) => a.paused);
  const killedAll = info.agents.some((a) => a.killed) && agents.length === 0;
  const total = balanceUsd(cfg, info.balances, prices);
  const exposure = exposureUsd(cfg, info.agents, info.balances, prices);
  const pct = total > 0 ? Math.min(100, (exposure / total) * 100) : 0;
  const funded = total > 0;
  const setupDone = funded && info.agents.length > 0 && ops.length > 0;
  const testnet = cfg.chainId !== 8453;
  const recent = ops.filter((o) => o.status !== "held").slice(0, 6);
  const marks = useArrivals(recent);
  const agentMarks = useArrivals(agents.map((a) => ({ id: a.id, status: agentState(a)[0] })));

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

  const tokens = Object.entries(info.balances).filter(([, raw]) => BigInt(raw) > 0n);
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
            {tokens.length === 0 && <span>Empty</span>}
            {tokens.map(([sym, raw]) => (
              <span key={sym}>
                {num(toNum(raw, decOf(cfg, sym)), sym === "USDC" ? 2 : 4)} {sym}
              </span>
            ))}
            {testnet && (
              <button type="button" className="link" disabled={!!busy} onClick={app.faucet} title="Test tokens, no value">
                + Add test USDC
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
              {testnet ? (
                <Btn kind="ink" size="sm" arrow="→" disabled={!!busy} onClick={app.faucet}>Add 1,000 test USDC</Btn>
              ) : (
                <Btn kind="ink" size="sm" arrow="→" onClick={() => app.ask({ k: "deposit" })}>Deposit</Btn>
              )}
            </Step>
            <Step n={2} done={info.agents.length > 0} title="Add your first agent" text="Pick what it may do and how much it may spend.">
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

// ------------------------------------------------------------------ agents
export function AgentsPage({ app }: { app: App }) {
  const [showOld, setShowOld] = useState(false);
  useNow(30000);
  const live = app.info.agents.filter((a) => a.exists && !a.killed).reverse();
  const old = app.info.agents.filter((a) => !a.exists || a.killed).reverse();
  const marks = useArrivals(app.info.agents.map((a) => ({ id: a.id, status: agentState(a)[0] })));
  return (
    <div className="stack" style={{ gap: 28 }}>
      <div className="page-h">
        <h1>Agents</h1>
      </div>
      <div className="sec-h">
        <p className="intro">Each agent has its own key and can only do what you allowed. Open one to see its limits and history, pause it or remove it.</p>
        <Btn kind="ink" arrow="+" disabled={!!app.busy} onClick={() => app.ask({ k: "new" })}>Add agent</Btn>
      </div>
      {live.length === 0 ? (
        <Empty title="No active agents" text="Add one from a template: trading, auto-buy, payments or pay-per-use." />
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

// ------------------------------------------------------------------ activity: the history
type FilterId = "all" | "held" | "stopped" | "done";
const FILTERS: { id: FilterId; label: string; match: (o: Op) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "held", label: "Needs you", match: (o) => o.status === "held" },
  { id: "stopped", label: "Blocked", match: (o) => ["blocked", "rejected", "denied", "failed"].includes(o.status) || o.source === "bypass" },
  { id: "done", label: "Completed", match: (o) => o.status === "confirmed" && o.source !== "bypass" },
];

export function ActivityPage({ app }: { app: App }) {
  const { ops, cfg } = app;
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
      (!needle || [humanSummary(cfg, o.summary), o.label, o.intent ?? "", o.reasons.join(" "), o.tx_hash ?? ""].join(" ").toLowerCase().includes(needle)),
  );
  const marks = useArrivals(ops);
  const days: [string, Op[]][] = [];
  for (const o of shown) {
    const k = dayKey(o.created_at);
    const last = days[days.length - 1];
    if (last && last[0] === k) last[1].push(o);
    else days.push([k, [o]]);
  }
  const download = () => {
    const blob = new Blob([opsCsv(cfg, shown)], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `killswitch-activity-${short(app.account).replace("…", "-")}.csv`;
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
                {label} · {short(id)}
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
export function SettingsPage({ app }: { app: App }) {
  const { cfg, info, owner } = app;
  return (
    <div>
      <div className="page-h">
        <h1>Settings</h1>
      </div>
      <Set title="Wallets" text="The protected wallet holds what your agents may use. Your own wallet is the master key.">
        <div className="group kvs">
          <Kv k="Protected wallet" mono={info.address} />
          <Kv k={owner.kind === "dev" ? "Owner · local test wallet" : "Owner · your browser wallet"} mono={owner.address} />
          <Kv k="Network">
            <p>{chainOf(cfg).name}</p>
          </Kv>
        </div>
        <div className="acts">
          <Btn kind="grey" size="sm" onClick={() => app.ask({ k: "deposit" })}>Deposit</Btn>
          <Btn kind="grey" size="sm" disabled={!!app.busy} onClick={() => app.ask({ k: "withdraw" })}>Withdraw</Btn>
          <Btn kind="grey" size="sm" disabled={!!app.busy} onClick={app.createAccount}>
            <Icon name="plus" size={13} /> Create another wallet
          </Btn>
          <Btn kind="ghost" size="sm" onClick={app.disconnect}>Disconnect</Btn>
        </div>
      </Set>
      <Set title="Guardian" text="It checks every agent action before it happens. It can pause an agent or add an extra check on big payments. It can never spend your money or raise a limit.">
        <div className="group kvs">
          <Kv k="Guardian address" mono={info.guardian} />
          <Kv k="Bond"><GuardianBadge app={app} /></Kv>
          <Kv k="Checks">
            <p>{cfg.llm ? "Rules, simulation and AI review" : "Rules and simulation"}</p>
          </Kv>
          <Kv k="AI review">
            <St s={cfg.llm ? "ok" : "off"}>{cfg.llm ? "On" : "Off: unusual payments wait for you"}</St>
          </Kv>
        </div>
      </Set>
      <LossReports app={app} />
      <Set
        title="Connected AI apps"
        text="Assistants that use your wallet through a link (claude.ai, ChatGPT and others), each through its own agent with its own limits. Disconnecting cuts it off at once and destroys its key."
      >
        <div className="group kvs">
          <Kv k="Connector link (claude.ai, ChatGPT → Settings → Connectors → Add)" mono={MCP_URL} />
        </div>
        <Connections app={app} />
      </Set>
      <Set
        title="Fund from your own wallet"
        text="Keep your money in your own MetaMask or Coinbase wallet and let this wallet draw on it only when an agent's payment needs it, up to a daily limit you approve in that wallet. Agents' own limits still apply; held or refused payments take nothing. Stop it here, or in MetaMask or Coinbase, at any time."
      >
        <BaseAccountFunding app={app} />
      </Set>
      <Set
        title="Paid sites (x402)"
        text="Sites and APIs your agents have paid per request, and the wallet each one is paid at. If a site suddenly asks to be paid somewhere else, the guardian stops the payment and pauses the agent. Forget a site only if you know it really moved."
      >
        <PaidSites app={app} />
      </Set>
      <Set title="Notifications" text="Alerts always show in the app and under the bell. A browser notification reaches you when this tab is in the background.">
        <div className="group kvs">
          <Kv k="When an agent needs you">
            <button type="button" className="toggle" role="switch" aria-checked={app.notify} aria-label="Browser notifications" onClick={() => app.setNotify(!app.notify)} />
          </Kv>
        </div>
      </Set>
      <Set title="Appearance" text="Light by default. Dark, or follow the system, if you prefer.">
        <Seg
          label="Theme"
          value={app.theme}
          onChange={app.setTheme}
          options={[
            { id: "light", label: "Light" },
            { id: "dark", label: "Dark" },
            { id: "system", label: "System" },
          ]}
        />
      </Set>
      <Set title="How you're protected" text="Three layers, each on its own.">
        <div className="layers">
          <Layer n={1} title="On-chain limits" text="Caps, allowed apps and expiry live in the wallet contract. Nobody can bypass them, not even us." />
          <Layer n={2} title="Guardian" text="Checks every action, holds unusual ones for you and pauses agents that misbehave." />
          <Layer n={3} title="Kill switch" text="One signature voids every agent's access at once." />
        </div>
      </Set>
    </div>
  );
}

/** The hosted MCP server's address: the site this app is served from, at /mcp. */
const MCP_URL = `${location.origin}/mcp`;

type Connection = { id: string; client: string; agentId: string; label: string; createdAt: number; lastUsed: number | null };

function Connections({ app }: { app: App }) {
  const [list, setList] = useState<Connection[] | null>(null);
  const [busy, setBusy] = useState("");
  const load = () =>
    api<{ connections: Connection[] }>(`/v1/accounts/${app.account}/connections`)
      .then((r) => setList(r.connections))
      .catch(() => setList([]));
  useEffect(() => {
    load();
  }, [app.account]);
  const disconnect = async (x: Connection) => {
    setBusy(x.id);
    try {
      const w = app.owner.wallet;
      const signature = await w.signMessage({ account: w.account!, message: `Killswitch: disconnect ${x.client} (${x.id}) from wallet ${app.account}` });
      await api(`/v1/accounts/${app.account}/connections/${x.id}/revoke`, { method: "POST", body: JSON.stringify({ signature }) });
      toasts.show({ tone: "ok", text: `${x.client} is disconnected. Its agent "${x.label}" can't act any more; remove it from Agents to tidy up.` });
      await load();
    } catch (e: any) {
      toasts.show({ tone: "bad", text: e?.shortMessage ?? e?.message ?? "Could not disconnect" });
    } finally {
      setBusy("");
    }
  };
  if (list === null) return <p className="fine">Loading…</p>;
  if (!list.length)
    return <Empty title="No AI apps connected" text="Add Killswitch as a connector in claude.ai or ChatGPT with this site's /mcp link; it asks you here to approve." />;
  return (
    <div className="group kvs">
      {list.map((x) => (
        <Kv key={x.id} k={x.client}>
          <span>
            agent “{x.label}” · {x.lastUsed ? `used ${ago(x.lastUsed)}` : "not used yet"}
          </span>
          <Btn kind="ghost" size="sm" disabled={!!busy} onClick={() => disconnect(x)}>
            {busy === x.id ? "Signing…" : "Disconnect"}
          </Btn>
        </Kv>
      ))}
    </div>
  );
}

/** Coinbase's SpendPermission EIP-712 struct, field for field (its SpendPermissionManager's domain and types). */
const SPEND_PERMISSION_FIELDS = [
  { name: "account", type: "address" },
  { name: "spender", type: "address" },
  { name: "token", type: "address" },
  { name: "allowance", type: "uint160" },
  { name: "period", type: "uint48" },
  { name: "start", type: "uint48" },
  { name: "end", type: "uint48" },
  { name: "salt", type: "uint256" },
  { name: "extraData", type: "bytes" },
];

type Funding = {
  kind?: "coinbase" | "metamask";
  token: string; address: Address; baseAccount: Address; active: boolean;
  balance: string; leftThisPeriod: string; available: string; allowance: string; periodSeconds: number; ends: number;
};

/** Funding from the owner's Coinbase Base Account: connect it (Coinbase's popup), set a daily limit, see it, stop it. */
function BaseAccountFunding({ app }: { app: App }) {
  const { cfg } = app;
  const [list, setList] = useState<Funding[] | null>(null);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [form, setForm] = useState(false);
  const [token, setToken] = useState("USDC");
  const [via, setVia] = useState<"metamask" | "coinbase">(app.owner.kind === "browser" ? "metamask" : "coinbase");
  const [limit, setLimit] = useState("50");
  const [step, setStep] = useState("");
  const tokens = Object.entries(cfg.tokens).filter(([k]) => k === "USDC" || k === "CUSDC");
  const load = async () => {
    const pub = createPublicClient({ chain: chainOf(cfg), transport: http(cfg.rpc) });
    // wallets made before funding have no fundingSource: they can't use it, a new wallet can
    const ok = await pub
      .readContract({ address: app.account, abi: KillswitchAccountAbi, functionName: "fundingSource", args: [cfg.tokens.USDC.address] })
      .then(() => true, () => false);
    setSupported(ok);
    const r = await api<{ funding: Funding[] }>(`/v1/accounts/${app.account}/funding`).catch(() => ({ funding: [] }));
    setList(r.funding);
  };
  useEffect(() => {
    load();
  }, [app.account]);

  const connect = async () => {
    const t = cfg.tokens[token];
    try {
      setStep("Opening Coinbase…");
      const { createBaseAccountSDK } = await import("@base-org/account");
      const provider = createBaseAccountSDK({ appName: "Killswitch", appChainIds: [cfg.chainId], appLogoUrl: `${location.origin}/icon-192.png` }).getProvider();
      // Ask for the permission the way Coinbase's own subscribe() does, which works on Base Sepolia too: no separate
      // sign-in first (a remembered session sits on Base mainnet and refuses other chains), just wallet_sign with the
      // permission for this network; Coinbase's popup signs in and fills in the Base Account itself.
      await provider.disconnect().catch(() => {});
      setStep("Sign in and approve the daily limit in Coinbase…");
      const now = Math.floor(Date.now() / 1000);
      const message = {
        account: "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", // Coinbase puts the Base Account here
        spender: getAddress(app.account),
        token: getAddress(t.address),
        allowance: parseUnits(limit || "0", t.decimals).toString(),
        period: 86400,
        start: now,
        end: 281474976710655, // no end date; the owner stops it here or in Coinbase
        salt: BigInt(keccak256(toHex(`${app.account}-${now}`))).toString(),
        extraData: "0x",
      };
      const result = (await provider.request({
        method: "wallet_sign",
        params: [{
          version: "1.0",
          request: {
            type: "0x01", // EIP-712 typed data
            data: {
              domain: { name: "Spend Permission Manager", version: "1", chainId: cfg.chainId, verifyingContract: SPEND_PERMISSION_MANAGER },
              types: { SpendPermission: SPEND_PERMISSION_FIELDS },
              primaryType: "SpendPermission",
              message,
            },
          },
          mutableData: { fields: ["message.account"] },
        }],
      })) as { signature: Hex; signedData: { message: typeof message } };
      if (!result?.signature || !result?.signedData?.message) throw new Error("Coinbase didn't return a signed permission");
      const permission = result.signedData.message;
      const baseAccount = getAddress(permission.account);

      // name it on the wallet (owner signature), unless it already is
      const pub = createPublicClient({ chain: chainOf(cfg), transport: http(cfg.rpc) });
      const current = await pub.readContract({ address: app.account, abi: KillswitchAccountAbi, functionName: "fundingSource", args: [t.address] });
      if (current.toLowerCase() !== baseAccount.toLowerCase()) {
        setStep("Naming it on your wallet (sign in your wallet)…");
        const named = await app.ownerTx(`Naming Base Account ${short(baseAccount)} as funding source`, app.account, KillswitchAccountAbi, "setFundingSource", [t.address, baseAccount], {
          text: "Base Account named.",
        });
        if (!named) return;
      }
      setStep("Saving…");
      await api(`/v1/accounts/${app.account}/funding`, { method: "POST", body: JSON.stringify({ permission, signature: result.signature }) });
      toasts.show({ tone: "ok", title: "Base Account connected", text: `This wallet can now draw up to ${limit} ${t.symbol} a day from ${short(baseAccount)}, only when an agent's payment needs it.` });
      setForm(false);
      await load();
    } catch (e: any) {
      const msg = e?.shortMessage ?? e?.message ?? "Could not connect the Base Account";
      toasts.show({ tone: /reject|denied|cancel/i.test(msg) ? "off" : "bad", text: msg });
    } finally {
      setStep("");
    }
  };
  /**
   * Testnet: Coinbase's popup doesn't sign on test networks, so make a real Coinbase smart wallet (Coinbase's own
   * factory, the contract behind a Base Account) owned by your browser wallet and by Coinbase's SpendPermissionManager,
   * as a Base Account is, and approve the daily limit from it with your browser wallet. Everything after that runs
   * through Coinbase's real contracts exactly as on mainnet; only who signs differs.
   */
  const connectTest = async () => {
    const t = cfg.tokens[token];
    const pub = createPublicClient({ chain: chainOf(cfg), transport: http(cfg.rpc) });
    const me = app.owner.address;
    try {
      const owners = [encodeAbiParameters([{ type: "address" }], [me]), encodeAbiParameters([{ type: "address" }], [SPEND_PERMISSION_MANAGER])];
      const nonce = BigInt(keccak256(toHex(`killswitch-test-base-account-${app.account}`)));
      const cb = await pub.readContract({ address: COINBASE_SMART_WALLET_FACTORY, abi: CoinbaseSmartWalletFactoryAbi, functionName: "getAddress", args: [owners, nonce] });
      const code = await pub.getCode({ address: cb });
      if (!code || code.length <= 2) {
        setStep("Creating a test Coinbase wallet (sign in your wallet)…");
        if (!(await app.ownerTx("Creating a test Coinbase smart wallet", COINBASE_SMART_WALLET_FACTORY, CoinbaseSmartWalletFactoryAbi, "createAccount", [owners, nonce], { text: `Test Coinbase wallet ${short(cb)} created.` }))) return;
      }
      const current = await pub.readContract({ address: app.account, abi: KillswitchAccountAbi, functionName: "fundingSource", args: [t.address] });
      if (current.toLowerCase() !== cb.toLowerCase()) {
        setStep("Naming it on your wallet (sign in your wallet)…");
        if (!(await app.ownerTx(`Naming ${short(cb)} as funding source`, app.account, KillswitchAccountAbi, "setFundingSource", [t.address, cb], { text: "Test Coinbase wallet named." }))) return;
      }
      const now = Math.floor(Date.now() / 1000);
      const permission = {
        account: cb, spender: getAddress(app.account), token: getAddress(t.address), allowance: parseUnits(limit || "0", t.decimals),
        period: 86400, start: now - 60, end: 281474976710655, salt: BigInt(now), extraData: "0x" as Hex,
      };
      setStep("Approving the daily limit (sign in your wallet)…");
      const approve = encodeFunctionData({ abi: SpendPermissionManagerAbi, functionName: "approve", args: [permission] });
      if (!(await app.ownerTx(`Approving ${limit} ${t.symbol} a day from ${short(cb)}`, cb, CoinbaseSmartWalletAbi, "execute", [SPEND_PERMISSION_MANAGER, 0n, approve], { text: "Daily limit approved in the Coinbase wallet." }))) return;
      setStep("Saving…");
      await api(`/v1/accounts/${app.account}/funding`, { method: "POST", body: JSON.stringify({ permission: permissionToWire(permission) }) });
      toasts.show({ tone: "ok", title: "Test Coinbase wallet connected", text: `This wallet can draw up to ${limit} ${t.symbol} a day from ${short(cb)}. Add test USDC to it, then let an agent pay.` });
      setForm(false);
      await load();
    } catch (e: any) {
      toasts.show({ tone: "bad", text: e?.shortMessage ?? e?.message ?? "Could not set up the test Coinbase wallet" });
    } finally {
      setStep("");
    }
  };
  /** MetaMask: an Advanced Permission (ERC-7715, "ERC-20 periodic") from the owner's own MetaMask account to this
   *  wallet, approved in MetaMask's own popup. The money stays in that MetaMask account. */
  const connectMetaMask = async () => {
    const t = cfg.tokens[token];
    try {
      if (app.owner.kind !== "browser") throw new Error("Connect with MetaMask (not the local test wallet) to use this");
      setStep("Approve the daily limit in MetaMask…");
      const { erc7715ProviderActions } = await import("@metamask/smart-accounts-kit/actions");
      const { decodeDelegations } = await import("@metamask/smart-accounts-kit/utils");
      const client = (app.owner.wallet as any).extend(erc7715ProviderActions());
      const now = Math.floor(Date.now() / 1000);
      const granted = await client.requestExecutionPermissions([
        {
          chainId: cfg.chainId,
          from: app.owner.address,
          to: app.account,
          expiry: now + 365 * 86400,
          permission: {
            type: "erc20-token-periodic",
            data: {
              tokenAddress: t.address,
              periodAmount: parseUnits(limit || "0", t.decimals),
              periodDuration: 86400,
              justification: `Your Killswitch wallet ${short(app.account)} draws on this only when one of your agents' payments needs it, within the agent's own limits.`,
            },
            isAdjustmentAllowed: true,
          },
        },
      ]);
      const g = granted?.[0];
      if (!g?.context) throw new Error("MetaMask didn't return a permission");
      const delegations = decodeDelegations(g.context);
      const source = getAddress(delegations[delegations.length - 1].delegator);
      const pub = createPublicClient({ chain: chainOf(cfg), transport: http(cfg.rpc) });
      const current = await pub.readContract({ address: app.account, abi: KillswitchAccountAbi, functionName: "fundingSource", args: [t.address] });
      if (current.toLowerCase() !== source.toLowerCase()) {
        setStep("Naming it on your wallet (sign in MetaMask)…");
        if (!(await app.ownerTx(`Naming MetaMask ${short(source)} as funding source`, app.account, KillswitchAccountAbi, "setFundingSource", [t.address, source], { text: "MetaMask named as the funding source." }))) return;
      }
      setStep("Saving…");
      await api(`/v1/accounts/${app.account}/funding`, { method: "POST", body: JSON.stringify({ kind: "metamask", context: g.context, delegationManager: g.delegationManager }) });
      toasts.show({ tone: "ok", title: "MetaMask connected", text: `This wallet can now draw up to ${limit} ${t.symbol} a day from your MetaMask ${short(source)}, only when an agent's payment needs it.` });
      setForm(false);
      await load();
    } catch (e: any) {
      const msg = e?.shortMessage ?? e?.message ?? "Could not connect MetaMask";
      toasts.show({ tone: /reject|denied|cancel/i.test(msg) ? "off" : "bad", text: msg });
    } finally {
      setStep("");
    }
  };
  const stop = (f: Funding) =>
    app.ownerTx(`Stopping funding from ${short(f.baseAccount)}`, app.account, KillswitchAccountAbi, "setFundingSource", [f.address, "0x0000000000000000000000000000000000000000"], {
      text: `This wallet no longer draws on ${short(f.baseAccount)}. To remove the permission in Coinbase too, revoke it at keys.coinbase.com.`,
    }).then(load);
  const topUp = (f: Funding) =>
    app.ownerTx(`Adding 100 test ${f.token} to your Base Account`, f.address, MockERC20Abi, "mint", [f.baseAccount, parseUnits("100", cfg.tokens.USDC.decimals)], {
      text: "100 test USDC added to your Base Account.",
    }).then(load);

  if (list === null || supported === null) return <p className="fine">Loading…</p>;
  if (!supported)
    return (
      <Empty
        title="This wallet predates Base Account funding"
        text="Wallets created from now on can draw on a Coinbase Base Account. Create another wallet (above) to use it; this one keeps working as it is."
      />
    );
  return (
    <div>
      {list.length > 0 && (
        <div className="group kvs">
          {list.map((f) => (
            <Kv key={f.token} k={`${f.token} · ${f.kind === "metamask" ? "MetaMask" : "Coinbase"} ${short(f.baseAccount)}`}>
              <span>
                {f.active
                  ? `${f.balance} there · ${f.leftThisPeriod} of ${f.allowance} left today`
                  : "stopped"}
              </span>
              {f.active && cfg.chainId !== 8453 && f.token === "USDC" && f.kind !== "metamask" && (
                <Btn kind="ghost" size="sm" disabled={!!app.busy} onClick={() => topUp(f)}>Add test USDC</Btn>
              )}
              {f.active && (
                <Btn kind="ghost" size="sm" disabled={!!app.busy} onClick={() => stop(f)}>Stop</Btn>
              )}
            </Kv>
          ))}
        </div>
      )}
      {!list.length && !form && (
        <Empty title="No wallet connected" text="Connect your MetaMask or Coinbase wallet to keep your money there until a payment needs it." />
      )}
      {form ? (
        <div className="group kvs">
          <Kv k="From">
            <select value={via} onChange={(e) => setVia(e.target.value as "metamask" | "coinbase")} disabled={!!step}>
              <option value="metamask" disabled={app.owner.kind !== "browser"}>MetaMask (this wallet's owner)</option>
              <option value="coinbase">Coinbase</option>
            </select>
          </Kv>
          <Kv k="Token">
            <select value={token} onChange={(e) => setToken(e.target.value)} disabled={!!step}>
              {tokens.map(([k, t]) => (
                <option key={k} value={k}>{t.symbol}</option>
              ))}
            </select>
          </Kv>
          <Kv k="Most this wallet may draw per day">
            <input type="text" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^0-9.]/g, ""))} disabled={!!step} style={{ width: "7em" }} />
          </Kv>
          {via === "coinbase" && cfg.chainId !== 8453 && (
            <p className="fine">
              On test networks Coinbase's popup doesn't sign, so this makes a real Coinbase smart wallet (Coinbase's own contract, the one behind a
              Base Account) owned by your browser wallet, and you approve the daily limit with it. Everything after that runs through Coinbase's
              real contracts, as on mainnet.
            </p>
          )}
          <div className="acts">
            {via === "metamask" ? (
              <Btn kind="ink" size="sm" disabled={!!step || !!app.busy || !(Number(limit) > 0)} onClick={connectMetaMask}>
                {step || "Approve in MetaMask"}
              </Btn>
            ) : cfg.chainId === 8453 ? (
              <Btn kind="ink" size="sm" disabled={!!step || !!app.busy || !(Number(limit) > 0)} onClick={connect}>
                {step || "Connect in Coinbase"}
              </Btn>
            ) : (
              <Btn kind="ink" size="sm" disabled={!!step || !!app.busy || !(Number(limit) > 0)} onClick={connectTest}>
                {step || "Create test Coinbase wallet"}
              </Btn>
            )}
            <Btn kind="ghost" size="sm" disabled={!!step} onClick={() => setForm(false)}>Cancel</Btn>
          </div>
        </div>
      ) : (
        <div className="acts">
          <Btn kind="grey" size="sm" disabled={!!app.busy} onClick={() => setForm(true)}>
            <Icon name="plus" size={13} /> Connect a wallet
          </Btn>
        </div>
      )}
    </div>
  );
}

function PaidSites({ app }: { app: App }) {
  const [sites, setSites] = useState<{ host: string; payTo: string }[] | null>(null);
  const [busy, setBusy] = useState("");
  const load = () =>
    api<{ sites: { host: string; payTo: string }[] }>(`/v1/accounts/${app.account}/x402-sites`)
      .then((r) => setSites(r.sites))
      .catch(() => setSites([]));
  useEffect(() => {
    load();
  }, [app.account]);
  const forget = async (host: string) => {
    setBusy(host);
    try {
      const w = app.owner.wallet;
      const signature = await w.signMessage({ account: w.account!, message: `Killswitch: forget paid site ${host} on ${app.account}` });
      await api(`/v1/accounts/${app.account}/x402-sites/forget`, { method: "POST", body: JSON.stringify({ host, signature }) });
      toasts.show({ tone: "ok", text: `${host} forgotten. Its next payment is checked as a new site.` });
      await load();
    } catch (e: any) {
      toasts.show({ tone: "bad", text: e?.shortMessage ?? e?.message ?? "Could not forget the site" });
    } finally {
      setBusy("");
    }
  };
  if (sites === null) return <p className="fine">Loading…</p>;
  if (!sites.length)
    return <Empty title="No paid sites yet" text="When an agent pays an x402 API (pay-per-use template), the site shows here." />;
  return (
    <div className="group kvs">
      {sites.map((s) => (
        <Kv key={s.host} k={s.host}>
          <span className="mono" title={s.payTo}>{short(s.payTo)}</span>
          <Btn kind="ghost" size="sm" disabled={!!busy} onClick={() => forget(s.host)}>
            {busy === s.host ? "Signing…" : "Forget"}
          </Btn>
        </Kv>
      ))}
    </div>
  );
}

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

export function Kv({ k, mono, children }: { k: string; mono?: string; children?: ReactNode }) {
  return (
    <div className="kv">
      <span className="lbl">{k}</span>
      <span className="v">
        {mono ? (
          <>
            <span className="mono" title={mono}>{mono}</span>
            <Copy text={mono} />
          </>
        ) : (
          children
        )}
      </span>
    </div>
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

// ------------------------------------------------------------------ loading
export function Skeleton() {
  return (
    <div className="stack" aria-busy="true" aria-label="Loading">
      <div className="skel skel-inst" />
      <div className="ag-cards">
        {[0, 1, 2].map((i) => <div key={i} className="skel" style={{ height: 126 }} />)}
      </div>
      <div className="sec">
        {[0, 1, 2, 3].map((i) => <div key={i} className="skel skel-row" />)}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ first run
export function Steps({ n, labels }: { n: number; labels: string[] }) {
  return (
    <ol className="steps" style={{ ["--n" as string]: labels.length }}>
      {labels.map((l, i) => (
        <li key={l} className={i + 1 < n ? "done" : i + 1 === n ? "on" : ""} aria-current={i + 1 === n ? "step" : undefined}>
          {l}
        </li>
      ))}
    </ol>
  );
}

export function Onboarding({ cfg, owner, loading, busy, onDev, onConnect, onCreate, onDisconnect }: {
  cfg: Config; owner: Owner | null; loading: boolean; busy: string | null; onDev: () => void;
  onConnect: (w: WalletInfo, step: (s: "account" | "network") => void, live: () => boolean) => Promise<void>; onCreate: () => void; onDisconnect: () => void;
}) {
  const step = !owner ? 1 : 2;
  return (
    <div className="onb">
      <div className="onb-l">
        <Aurora kind="panel" />
        <a className="logo onb-logo" href={HOME_URL} aria-label="Killswitch website">
          <Logo />
        </a>
        <div className="onb-copy">
          <h1>
            <span className="ln">Let AI use your money.</span> <span className="ln red">Never lose control of it.</span>
          </h1>
          <p className="lead">Give any AI agent a wallet with hard limits. The blockchain enforces them, a guardian watches every move, and one tap stops everything.</p>
        </div>
        <ul className="ticks">
          <li><Sq /> Your keys stay yours. Agents get their own limited key.</li>
          <li><Sq /> Daily caps the agent can't exceed, even if it's hacked.</li>
          <li><Sq /> One button to stop every agent at once.</li>
        </ul>
      </div>
      <div className="onb-r">
        <div className="onb-card" key={step}>
          <Steps n={step} labels={["Connect wallet", "Protected wallet", "First agent"]} />
          {step === 1 && <ConnectStep cfg={cfg} onConnect={onConnect} onDev={onDev} />}
          {step === 2 &&
            (loading ? (
              <St s="wait">Loading your wallets</St>
            ) : (
              <>
                <h2>Create your protected wallet</h2>
                <p>A smart wallet, owned by the wallet below. You move in only what your agents should be able to use.</p>
                <div className="owned">
                  <Identicon address={owner!.address} size={34} />
                  <span className="owned-t">
                    <b title={owner!.address}>{short(owner!.address)}</b>
                    <span>
                      {ownerName(owner!)} · {chainOf(cfg).name}
                    </span>
                  </span>
                  <button type="button" className="linkish" disabled={!!busy} onClick={onDisconnect}>
                    Disconnect
                  </button>
                </div>
                <div className="flow">
                  <div><span className="lbl">Yours</span><b>Your wallet</b><span>The master key. Stays where it is.</span></div>
                  <i aria-hidden="true">→</i>
                  <div><span className="lbl">New</span><b>Protected wallet</b><span>Holds agent funds, enforces limits.</span></div>
                  <i aria-hidden="true">→</i>
                  <div><span className="lbl">Later</span><b>AI agents</b><span>Act only inside your rules.</span></div>
                  <b className="flow-tok" aria-hidden="true" />
                </div>
                <Btn kind="ink" size="lg" full arrow="→" busy={busy ? busy : null} onClick={onCreate}>Create protected wallet</Btn>
                <p className="muted onb-fine">One signature with your wallet on {chainOf(cfg).name}.</p>
              </>
            ))}
        </div>
      </div>
    </div>
  );
}
