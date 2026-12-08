// Killswitch on Solana (devnet): the owner connects Phantom, creates a protected wallet, adds agents with daily caps,
// approves held payments, pauses or stops agents, and sees everything the agents tried. The owner's own actions are
// built here, signed in Phantom and sent by the relay (so the browser needs no Solana connection of its own); agents'
// payments go through the relay's guardian. Same look and parts as the Base app.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
// the browser build of Anchor has named exports only (Node gets CommonJS with a default)
import { AnchorProvider, BN, Program, utils } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { KILLSWITCH_SOLANA_IDL, vaultPda, walletPda } from "../../../../shared/solana";
import "./solana.css";
import { Logo } from "../brand";
import { Btn, Copy, Empty, HoldButton, St, Toasts, toasts, type Tone } from "../kit";
import { api } from "../lib";

const bs58 = utils.bytes.bs58;

// ------------------------------------------------------------------ types from the relay
type SolCfg = { cluster: string; programId: string; rpc: string; guardian: string; relayer: string; tokens: Record<string, { symbol: string; mint: string; decimals: number; faucet?: boolean }> };
type Limit = { mint: string; symbol: string; decimals: number; maxPerPeriod: string; cosignAbove: string; period: number; remaining: string; text: string };
type Agent = { id: string; address: string; label: string; sessionKey: string; validUntil: number; nonce: string; paused: boolean; exists: boolean; killed: boolean; expired: boolean; active: boolean; limits: Limit[] };
type WalletInfo = { address: string; owner: string; guardian: string; epoch: string; vault: string; balances: Record<string, string>; agents: Agent[] };
type Op = {
  id: string; agent_id: string; status: string; verdict: string | null; summary: string | null; reasons: string[]; intent: string | null;
  recipient: string; recipient_owner: string | null; amount: string; mint: string; tx: string | null; source: string; created_at: number;
};

type Phantom = {
  publicKey: PublicKey | null; isConnected: boolean;
  connect(o?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: PublicKey }>;
  disconnect(): Promise<void>;
  signTransaction(tx: Transaction): Promise<Transaction>;
  signMessage(m: Uint8Array, enc?: string): Promise<{ signature: Uint8Array }>;
};
const phantom = (): Phantom | null => {
  const w = window as any;
  return w.phantom?.solana ?? (w.solana?.isPhantom ? w.solana : null);
};

const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const units = (raw: string | bigint, decimals: number) => (Number(raw) / 10 ** decimals).toLocaleString("en-US", { maximumFractionDigits: 2 });
const toRaw = (v: string, decimals: number) => {
  const [w, f = ""] = v.trim().split(".");
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
};
const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - (t < 1e12 ? t * 1000 : t)) / 1000));
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};
const explorer = (kind: "tx" | "address", v: string) => `https://explorer.solana.com/${kind}/${v}?cluster=devnet`;
const ls = { get: (k: string) => localStorage.getItem(k) ?? "", set: (k: string, v: string) => (v ? localStorage.setItem(k, v) : localStorage.removeItem(k)) };

export function switchToBase() {
  localStorage.setItem("ks.network", "base");
  location.hash = "";
  location.reload();
}

// ------------------------------------------------------------------ the app
export function SolanaApp() {
  const [cfg, setCfg] = useState<SolCfg | null>(null);
  const [cfgErr, setCfgErr] = useState("");
  const [owner, setOwner] = useState<PublicKey | null>(null);
  const [wallets, setWallets] = useState<string[] | null>(null);
  const [wallet, setWallet] = useState<string>("");
  const [info, setInfo] = useState<WalletInfo | null>(null);
  const [ops, setOps] = useState<Op[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<{ label: string; agentId: string; key: string } | null>(null);

  useEffect(() => {
    api<SolCfg>("/v1/sol/config").then(setCfg, (e) => setCfgErr(String(e.message ?? e)));
  }, []);

  // reconnect quietly if this site is already trusted in Phantom
  useEffect(() => {
    const p = phantom();
    p?.connect({ onlyIfTrusted: true }).then((r) => setOwner(r.publicKey), () => {});
  }, []);

  const program = useMemo(() => {
    if (!cfg) return null;
    // only builds instructions: reads and sends go through the relay
    const dummy = { publicKey: PublicKey.default, signTransaction: async (t: any) => t, signAllTransactions: async (t: any) => t };
    return new Program(KILLSWITCH_SOLANA_IDL as any, new AnchorProvider(new Connection(cfg.rpc), dummy as any, {}));
  }, [cfg]);
  const usdc = cfg ? Object.values(cfg.tokens)[0] : null;

  // the owner's wallets; the last one used is opened
  useEffect(() => {
    if (!owner || !cfg) return;
    setWallets(null);
    api<{ wallets: string[] }>(`/v1/sol/wallets?owner=${owner.toBase58()}`).then(({ wallets }) => {
      setWallets(wallets);
      const last = ls.get("ks.sol.wallet");
      setWallet(wallets.includes(last) ? last : wallets[0] ?? "");
    }, (e) => toasts.show({ tone: "bad", title: "Couldn't load your wallets", text: e.message }));
    // testnet: a little SOL so Phantom can pay the network fees
    api("/v1/sol/gas", { method: "POST", body: JSON.stringify({ address: owner.toBase58() }) }).catch(() => {});
  }, [owner, cfg]);

  const refresh = useCallback(async () => {
    if (!wallet) return setInfo(null);
    const [w, o] = await Promise.all([api<WalletInfo>(`/v1/sol/wallets/${wallet}`), api<{ ops: Op[] }>(`/v1/sol/wallets/${wallet}/ops`)]);
    setInfo(w);
    setOps(o.ops);
  }, [wallet]);
  useEffect(() => {
    if (!wallet) return;
    ls.set("ks.sol.wallet", wallet);
    refresh().catch(() => {});
    const t = setInterval(() => refresh().catch(() => {}), 5000);
    return () => clearInterval(t);
  }, [wallet, refresh]);

  // ---- actions
  async function connect() {
    const p = phantom();
    if (!p) {
      window.open("https://phantom.com/download", "_blank", "noopener");
      return;
    }
    try {
      setOwner((await p.connect()).publicKey);
    } catch (e: any) {
      toasts.show({ tone: "hold", title: "Not connected", text: e?.message ?? "Phantom didn't connect." });
    }
  }
  async function disconnect() {
    await phantom()?.disconnect().catch(() => {});
    setOwner(null); setWallets(null); setWallet(""); setInfo(null); setOps([]);
  }

  /** Build, sign in Phantom, send through the relay. */
  async function run(label: string, ixs: () => Promise<TransactionInstruction[]>, done: string) {
    const p = phantom();
    if (!p || !owner) return false;
    setBusy(label);
    const id = toasts.show({ tone: "wait", title: label, text: "Confirm in Phantom.", sticky: true, busy: true });
    try {
      const list = await ixs();
      const bh = await api<{ blockhash: string; lastValidBlockHeight: number }>("/v1/sol/blockhash");
      const tx = new Transaction({ feePayer: owner, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...list);
      const signed = await p.signTransaction(tx);
      toasts.update(id, { text: "Sending to Solana…" });
      const r = await api<{ tx: string }>("/v1/sol/tx", { method: "POST", body: JSON.stringify({ tx: signed.serialize().toString("base64"), lastValidBlockHeight: bh.lastValidBlockHeight }) });
      toasts.update(id, { tone: "ok", text: done, sticky: false, busy: false, action: { label: "View", run: () => window.open(explorer("tx", r.tx), "_blank", "noopener") } });
      await refresh().catch(() => {});
      return true;
    } catch (e: any) {
      const msg = /reject|denied|cancel/i.test(String(e?.message)) ? "You cancelled it in Phantom." : e?.message ?? String(e);
      toasts.update(id, { tone: "bad", text: msg, sticky: false, busy: false });
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function createWallet() {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const address = walletPda(owner!, salt).toBase58();
    const ok = await run("Creating your protected wallet", async () => [
      await program!.methods.createWallet([...salt], new PublicKey(cfg!.guardian)).accounts({ owner: owner! } as any).instruction(),
    ], "Your protected wallet is ready.");
    if (ok) {
      setWallets((w) => [...(w ?? []), address]);
      setWallet(address);
    }
  }

  async function faucet() {
    setBusy("Adding test USDC");
    try {
      const r = await api<{ sent: string }>("/v1/sol/faucet", { method: "POST", body: JSON.stringify({ wallet }) });
      toasts.show({ tone: "ok", title: "Test funds added", text: `${r.sent} is in your protected wallet.` });
      await refresh();
    } catch (e: any) {
      toasts.show({ tone: "hold", title: "Faucet", text: e.message });
    } finally {
      setBusy(null);
    }
  }

  async function grant(label: string, perDay: string, cosign: string, days: number) {
    const key = Keypair.generate();
    const agentId = crypto.getRandomValues(new Uint8Array(32));
    const w = new PublicKey(wallet);
    const ok = await run("Adding the agent", async () => [
      await program!.methods
        .grant([...agentId], label, key.publicKey, new BN(Math.floor(Date.now() / 1000) + days * 86400), [
          { mint: new PublicKey(usdc!.mint), maxPerPeriod: new BN(toRaw(perDay, usdc!.decimals).toString()), cosignAbove: new BN(toRaw(cosign, usdc!.decimals).toString()), period: new BN(86400) },
        ])
        .accounts({ owner: owner!, wallet: w } as any)
        .instruction(),
    ], `${label} can now spend up to ${perDay} ${usdc!.symbol} a day.`);
    if (ok) {
      setAdding(false);
      setCreated({ label, agentId: hex(agentId), key: bs58.encode(key.secretKey) });
    }
  }

  const agentIx = (name: "pause" | "unpause" | "revoke", a: Agent) => async () => {
    const accts = name === "pause" ? { signer: owner!, wallet: new PublicKey(wallet), agent: new PublicKey(a.address) } : { owner: owner!, wallet: new PublicKey(wallet), agent: new PublicKey(a.address) };
    return [await (program!.methods as any)[name]().accounts(accts).instruction()];
  };
  const pause = (a: Agent) => run(`Pausing ${a.label}`, agentIx("pause", a), `${a.label} is paused. It can't spend until you resume it.`);
  const resume = (a: Agent) => run(`Resuming ${a.label}`, agentIx("unpause", a), `${a.label} can spend again, within its limits.`);
  const revoke = (a: Agent) => run(`Removing ${a.label}`, agentIx("revoke", a), `${a.label} no longer has access.`);
  const killAll = () =>
    run("Stopping every agent", async () => [await program!.methods.killAll().accounts({ owner: owner!, wallet: new PublicKey(wallet) } as any).instruction()], "Every agent is stopped. Their keys no longer work.");

  async function withdraw(amount: string) {
    const mint = new PublicKey(usdc!.mint);
    const w = new PublicKey(wallet);
    const to = getAssociatedTokenAddressSync(mint, owner!);
    return run("Moving funds to your Phantom", async () => [
      createAssociatedTokenAccountIdempotentInstruction(owner!, to, owner!, mint),
      await program!.methods
        .ownerWithdraw(new BN(toRaw(amount, usdc!.decimals).toString()))
        .accounts({ owner: owner!, wallet: w, vault: vaultPda(w), mint, from: getAssociatedTokenAddressSync(mint, vaultPda(w), true), to, tokenProgram: TOKEN_PROGRAM_ID } as any)
        .instruction(),
    ], `${amount} ${usdc!.symbol} is in your Phantom wallet.`);
  }

  async function decide(op: Op, approve: boolean) {
    const p = phantom();
    if (!p) return;
    setBusy(approve ? "Approving" : "Denying");
    try {
      const { signature } = await p.signMessage(new TextEncoder().encode(`Killswitch: ${approve ? "approve" : "deny"} operation ${op.id}`), "utf8");
      const r = await api<{ status: string; tx?: string }>(`/v1/sol/ops/${op.id}/decision`, { method: "POST", body: JSON.stringify({ approve, signature: hex(signature) }) });
      toasts.show({ tone: approve ? "ok" : "off", title: approve ? "Approved" : "Denied", text: approve ? `Paid: ${r.status}.` : "Nothing was sent." });
      await refresh();
    } catch (e: any) {
      toasts.show({ tone: "bad", title: "Not done", text: /reject|cancel/i.test(String(e?.message)) ? "You cancelled it in Phantom." : e.message });
    } finally {
      setBusy(null);
    }
  }

  // ---- screens
  const body = (): ReactNode => {
    if (cfgErr) return <Center title="Solana isn't available right now" text={`The relay didn't answer for Solana (${cfgErr}). Try again in a minute, or use Base.`} />;
    if (!cfg || (owner && wallets === null)) return <Center title="Loading…" text="" />;
    if (!owner) {
      return (
        <Center title="Protect your AI agents' spending on Solana" text="Connect Phantom. You stay the owner: agents get capped, time-limited permissions you can pause or stop any time.">
          <Btn kind="red" size="lg" arrow="→" onClick={connect}>{phantom() ? "Connect Phantom" : "Install Phantom"}</Btn>
          <p className="muted" style={{ marginTop: 18, fontSize: 13 }}>
            This is the Solana <b>devnet</b> (test money). In Phantom, turn on <b>Settings → Developer settings → Testnet mode</b> and pick <b>Solana Devnet</b>.
          </p>
        </Center>
      );
    }
    if (!wallet) {
      return (
        <Center title="Create your protected wallet" text="Your agents spend from this wallet, never from your Phantom. You decide what goes in, and you can take it out any time.">
          <Btn kind="red" size="lg" arrow="→" busy={busy} onClick={createWallet}>Create protected wallet</Btn>
          <p className="muted" style={{ marginTop: 18, fontSize: 13 }}>Network fees on devnet are free: we've sent your Phantom a little test SOL.</p>
        </Center>
      );
    }
    if (!info) return <Center title="Loading your wallet…" text="" />;
    return walletPage();
  };

  function walletPage() {
    const i = info!;
    const live = i.agents.filter((a) => a.exists && !a.killed);
    const held = ops.filter((o) => o.status === "held");
    const balance = units(i.balances[usdc!.symbol] ?? "0", usdc!.decimals);
    const funded = Number(i.balances[usdc!.symbol] ?? "0") > 0;
    let tone: Tone = "ok";
    let headline = "Everything is safe.";
    if (held.length) { tone = "wait"; headline = `${held.length} payment${held.length > 1 ? "s" : ""} waiting for you.`; }
    else if (live.some((a) => a.paused)) { tone = "hold"; headline = "An agent is paused."; }
    return (
      <>
        <section className="sec">
          <div className="sec-h"><h2>Your protected wallet</h2><div className="r"><St s={tone}>{tone === "ok" ? "All clear" : tone === "wait" ? "Needs you" : "Paused"}</St></div></div>
          <p style={{ fontSize: 20, margin: "4px 0 14px" }}>{headline}</p>
          <div className="kv"><span className="lbl">Balance</span><div className="v"><b style={{ fontSize: 22 }}>{balance} {usdc!.symbol}</b></div></div>
          <div className="kv"><span className="lbl">Wallet</span><div className="v"><a className="mono" href={explorer("address", i.address)} target="_blank" rel="noreferrer">{short(i.address)}</a> <Copy text={i.address} /></div></div>
          <div className="kv"><span className="lbl">Guardian</span><div className="v"><span className="mono">{short(i.guardian)}</span> <span className="muted">Killswitch guardian: can pause agents and co-signs big payments. It can never move your money.</span></div></div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
            {usdc!.faucet && <Btn kind="ink" size="sm" busy={busy === "Adding test USDC" ? busy : null} disabled={!!busy} onClick={faucet}>Add 1,000 test {usdc!.symbol}</Btn>}
            <Withdraw disabled={!!busy || !funded} onWithdraw={withdraw} symbol={usdc!.symbol} />
          </div>
        </section>

        {held.length > 0 && (
          <section className="sec">
            <div className="sec-h"><h2>Needs your approval</h2><div className="r"><span className="st wait">{held.length} waiting</span></div></div>
            {held.map((o) => (
              <div key={o.id} className="row op" style={{ alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                <div className="t" style={{ flex: 1, minWidth: 220 }}>
                  <b>{agentName(i, o.agent_id)}: {o.summary ?? `send ${units(o.amount, usdc!.decimals)} ${usdc!.symbol}`}</b>
                  {o.intent && <span className="lbl">Agent says: “{o.intent}”</span>}
                  {o.reasons.slice(0, 2).map((r, k) => <span key={k} className="lbl">· {r}</span>)}
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <Btn kind="ink" size="sm" disabled={!!busy} onClick={() => decide(o, true)}>Approve</Btn>
                  <Btn kind="line" size="sm" disabled={!!busy} onClick={() => decide(o, false)}>Deny</Btn>
                </div>
              </div>
            ))}
          </section>
        )}

        <section className="sec">
          <div className="sec-h"><h2>Agents</h2><div className="r">{!adding && <Btn kind="ink" size="sm" arrow="+" disabled={!!busy || !funded} onClick={() => setAdding(true)}>Add agent</Btn>}</div></div>
          {!funded && live.length === 0 && <p className="muted">Add test {usdc!.symbol} first, then add your first agent.</p>}
          {adding && <NewAgent symbol={usdc!.symbol} busy={busy} onCancel={() => setAdding(false)} onGrant={grant} />}
          {live.length === 0 && !adding ? (
            funded && <Empty title="No agents yet" text="Add an agent, then connect it to Claude or your own code." />
          ) : (
            <div className="list">
              {live.slice().reverse().map((a) => (
                <div key={a.id} className="row ag" style={{ gap: 12, flexWrap: "wrap" }}>
                  <div className="t" style={{ flex: 1, minWidth: 220 }}>
                    <b>{a.label}</b>
                    <span className="lbl">
                      {a.limits.map((l) => `${units(BigInt(l.maxPerPeriod) - BigInt(l.remaining), l.decimals)} of ${units(l.maxPerPeriod, l.decimals)} ${l.symbol} used today · you co-sign above ${units(l.cosignAbove, l.decimals)}`).join(" · ")}
                    </span>
                    <span className="lbl">{a.expired ? "Expired" : `Until ${new Date(a.validUntil * 1000).toLocaleDateString()}`} · key {short(a.sessionKey)}</span>
                  </div>
                  <St s={a.paused ? "hold" : a.expired ? "off" : "ok"}>{a.paused ? "Paused" : a.expired ? "Expired" : "Active"}</St>
                  <div style={{ display: "flex", gap: 8 }}>
                    {a.paused
                      ? <Btn kind="ink" size="sm" disabled={!!busy} onClick={() => resume(a)}>Resume</Btn>
                      : <Btn kind="line" size="sm" disabled={!!busy} onClick={() => pause(a)}>Pause</Btn>}
                    <Btn kind="ghost" size="sm" disabled={!!busy} onClick={() => revoke(a)}>Remove</Btn>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="sec">
          <div className="sec-h"><h2>Activity</h2></div>
          {ops.length === 0 ? <Empty title="Nothing yet" text="Everything your agents try appears here, live." /> : (
            <div className="list">
              {ops.slice(0, 30).map((o) => (
                <div key={o.id} className="row op" style={{ gap: 12 }}>
                  <div className="t" style={{ flex: 1 }}>
                    <b>{agentName(i, o.agent_id)}: {o.summary ?? `send ${units(o.amount, usdc!.decimals)} ${usdc!.symbol} to ${short(o.recipient_owner ?? o.recipient)}`}</b>
                    {o.reasons.length > 0 && <span className="lbl">{o.reasons[0]}</span>}
                    <span className="lbl">{ago(o.created_at)}{o.source === "bypass" ? " · sent around Killswitch" : ""}{o.tx ? <> · <a href={explorer("tx", o.tx)} target="_blank" rel="noreferrer">view</a></> : null}</span>
                  </div>
                  <St s={opTone(o.status)}>{opLabel(o.status)}</St>
                </div>
              ))}
            </div>
          )}
        </section>

        {live.length > 0 && (
          <section className="sec">
            <div className="sec-h"><h2>Kill switch</h2></div>
            <p className="muted" style={{ marginBottom: 12 }}>Stop every agent at once. Their keys stop working immediately; to use an agent again, add it again.</p>
            <HoldButton busy={busy === "Stopping every agent" ? busy : null} disabled={!!busy} onDone={killAll}>Hold to stop every agent</HoldButton>
          </section>
        )}
      </>
    );
  }

  return (
    <div className="sol-app">
      <header className="sol-top">
        <span className="logo"><Logo /></span>
        <span className="net" title="Solana devnet: test money"><i aria-hidden="true" />Solana Devnet</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="link" onClick={switchToBase}>Switch to Base</button>
        {owner && (
          <>
            <span className="mono muted" title={owner.toBase58()}>{short(owner.toBase58())}</span>
            <button type="button" className="link" onClick={disconnect}>Disconnect</button>
          </>
        )}
      </header>
      <main className="sol-main">{body()}</main>
      {created && <AgentKey c={created} wallet={wallet} onClose={() => setCreated(null)} />}
      <Toasts />
    </div>
  );
}

// ------------------------------------------------------------------ parts
const opTone = (s: string): Tone => (s === "confirmed" ? "ok" : s === "held" || s === "pending" ? "wait" : s === "denied" ? "off" : "bad");
const opLabel = (s: string) => ({ confirmed: "Paid", held: "Waiting for you", pending: "Checking", blocked: "Blocked", rejected: "Stopped", denied: "Denied", failed: "Failed" } as Record<string, string>)[s] ?? s;
const agentName = (i: WalletInfo, id: string) => i.agents.find((a) => a.id === id)?.label ?? "Agent";

function Center({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <section className="sol-center">
      <h1>{title}</h1>
      {text && <p className="muted">{text}</p>}
      {children}
    </section>
  );
}

function NewAgent({ symbol, busy, onCancel, onGrant }: { symbol: string; busy: string | null; onCancel: () => void; onGrant: (label: string, perDay: string, cosign: string, days: number) => void }) {
  const [label, setLabel] = useState("Payments bot");
  const [perDay, setPerDay] = useState("50");
  const [cosign, setCosign] = useState("20");
  const [days, setDays] = useState("30");
  const bad = !label.trim() || !(Number(perDay) > 0) || !(Number(cosign) >= 0) || !(Number(days) >= 1) || label.length > 32;
  return (
    <div className="sol-form">
      <label className="field"><span className="lbl">Name</span><span className="input"><input value={label} maxLength={32} onChange={(e) => setLabel(e.target.value)} /></span></label>
      <label className="field"><span className="lbl">Can spend per day</span><span className="input"><input inputMode="decimal" value={perDay} onChange={(e) => setPerDay(e.target.value)} /><span className="affix">{symbol}</span></span></label>
      <label className="field"><span className="lbl">Guardian co-signs single payments above</span><span className="input"><input inputMode="decimal" value={cosign} onChange={(e) => setCosign(e.target.value)} /><span className="affix">{symbol}</span></span></label>
      <label className="field"><span className="lbl">Access lasts</span><span className="input"><input inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} /><span className="affix">days</span></span></label>
      <div style={{ display: "flex", gap: 8 }}>
        <Btn kind="red" size="sm" arrow="→" busy={busy === "Adding the agent" ? busy : null} disabled={bad || !!busy} onClick={() => onGrant(label.trim(), perDay, cosign, Math.floor(Number(days)))}>Add agent</Btn>
        <Btn kind="ghost" size="sm" disabled={!!busy} onClick={onCancel}>Cancel</Btn>
      </div>
    </div>
  );
}

function Withdraw({ disabled, symbol, onWithdraw }: { disabled: boolean; symbol: string; onWithdraw: (amount: string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  if (!open) return <Btn kind="line" size="sm" disabled={disabled} onClick={() => setOpen(true)}>Withdraw to Phantom</Btn>;
  return (
    <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
      <span className="input" style={{ width: 150 }}><input inputMode="decimal" placeholder="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} /><span className="affix">{symbol}</span></span>
      <Btn kind="ink" size="sm" disabled={!(Number(amount) > 0)} onClick={async () => { if (await onWithdraw(amount)) { setOpen(false); setAmount(""); } }}>Withdraw</Btn>
      <Btn kind="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Btn>
    </span>
  );
}

/** Shown once, right after an agent is added: the settings to give the AI. The key isn't stored anywhere else. */
function AgentKey({ c, wallet, onClose }: { c: { label: string; agentId: string; key: string }; wallet: string; onClose: () => void }) {
  const relay = location.origin;
  const isWin = /Windows/i.test(navigator.userAgent);
  const slug = c.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "agent";
  const name = `killswitch-sol-${slug}-${c.agentId.slice(0, 4)}`;
  const env: [string, string][] = [["KS_CHAIN", "solana"], ["KS_RELAY", relay], ["KS_SOL_WALLET", wallet], ["KS_SOL_AGENT_ID", c.agentId], ["KS_SOL_SESSION_KEY", c.key]];
  const claude = `claude mcp add ${name} --scope user ${env.map(([k, v]) => `-e ${k}=${v}`).join(" ")} -- ${isWin ? "cmd /c npx" : "npx"} -y killswitch-wallet-mcp@latest`;
  const envText = env.map(([k, v]) => `${k}=${v}`).join("\n");
  return (
    <div className="sol-modal" role="dialog" aria-label="Connect your agent">
      <div className="sol-modal-in">
        <h2>Connect “{c.label}”</h2>
        <p className="muted">Give these settings to your AI. <b>The key is shown only now</b>: Killswitch doesn't keep it. Anyone with it can spend only within this agent's limits, and you can pause or remove it any time.</p>
        <div className="sec-h" style={{ marginTop: 16 }}><h2 style={{ fontSize: 14 }}>Claude Code</h2><div className="r"><Copy text={claude} label="Copy command" /></div></div>
        <pre className="sol-code">{claude}</pre>
        <div className="sec-h" style={{ marginTop: 16 }}><h2 style={{ fontSize: 14 }}>Settings (any MCP app or your own code)</h2><div className="r"><Copy text={envText} label="Copy settings" /></div></div>
        <pre className="sol-code">{envText}</pre>
        <div style={{ marginTop: 16 }}><Btn kind="ink" arrow="✓" onClick={onClose}>I've saved it</Btn></div>
      </div>
    </div>
  );
}
