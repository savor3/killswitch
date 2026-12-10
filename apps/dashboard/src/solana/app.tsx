// Killswitch on Solana (devnet), with the Base app's look: the side rail, the top bar, Home / Agents / Activity /
// Settings, the same dialogs and drawers, and the same two-step start (connect, create the protected wallet).
// The owner signs in their wallet app (Phantom or Solflare); the relay sends the owner's transactions (the browser needs no Solana connection,
// and never sees the RPC key) and puts agents' payments through the guardian.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
// the browser build of Anchor has named exports only (Node gets CommonJS with a default)
import { AnchorProvider, BN, Program, utils } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createApproveInstruction, createAssociatedTokenAccountIdempotentInstruction, createRevokeInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { KILLSWITCH_SOLANA_IDL, fundingPda, swapRulesPda, vaultPda, walletPda } from "../../../../shared/solana";
import { Aurora } from "../aurora";
import { Logo } from "../brand";
import { Btn, Identicon, Px, Sq, St, Toasts, Tween, toasts, useDismiss } from "../kit";
import { HOME_URL, api } from "../lib";
import { Skeleton, Steps } from "../pages";
import { Boot } from "../shell";
import { Icon, usd } from "../ui";
import { ActivityPage, AgentsPage, Flows, HomePage, SettingsPage, switchToBase } from "./views";
import { SolStakingPage } from "./staking";
import {
  SOL_EXPLORER, idHex, shortSol, toRaw, units, type Created, type GrantForm, type Page, type Panel, type Pend, type Sheet,
  KINDS, type ConnectReq, type SolAgent, type SolApp, type SolCfg, type SolOp, type SolWallet, type Theme,
} from "./types";

// an AI app's sign-in request, kept until the owner is connected and has a wallet (it may take a few steps)
const REQ_KEY = "ks.sol.connectApp";
{
  const m = location.hash.match(/^#sol-connect-app=([\w-]+)/);
  if (m) {
    sessionStorage.setItem(REQ_KEY, m[1]);
    history.replaceState(null, "", location.pathname + location.search + "#home");
  }
}

const bs58 = utils.bytes.bs58;
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const ls = {
  get: (k: string) => { try { return localStorage.getItem(k) ?? ""; } catch { return ""; } },
  set: (k: string, v: string) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* private mode */ } },
};

/** The owner's Solana wallet app (Phantom, Solflare), the same few calls for each. */
type Phantom = {
  publicKey: PublicKey | null;
  connect(o?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: PublicKey }>;
  disconnect(): Promise<void>;
  signTransaction(tx: Transaction): Promise<Transaction>;
  signMessage(m: Uint8Array, enc?: string): Promise<{ signature: Uint8Array }>;
  on?(ev: string, f: (...a: any[]) => void): void;
  off?(ev: string, f: (...a: any[]) => void): void;
};
export type WalletApp = "phantom" | "solflare";
const WALLET_APPS: Record<WalletApp, { name: string; url: string; get: () => any }> = {
  phantom: { name: "Phantom", url: "https://phantom.com/download", get: () => { const w = window as any; return w.phantom?.solana ?? (w.solana?.isPhantom ? w.solana : null); } },
  solflare: { name: "Solflare", url: "https://solflare.com/download", get: () => { const w = window as any; return w.solflare?.isSolflare ? w.solflare : null; } },
};
/** Solflare connects without returning the key, can't connect "only if trusted", and returns a signature as bytes. */
function adapt(app: WalletApp, raw: any): Phantom {
  if (app === "phantom") return raw;
  return {
    get publicKey() { return raw.publicKey ?? null; },
    async connect(o) {
      if (o?.onlyIfTrusted && !raw.isConnected) throw new Error("not connected yet");
      if (!raw.isConnected) await raw.connect();
      return { publicKey: raw.publicKey };
    },
    disconnect: () => raw.disconnect(),
    signTransaction: (tx) => raw.signTransaction(tx),
    async signMessage(m, enc) {
      const r = await raw.signMessage(m, enc);
      return r?.signature ? r : { signature: r };
    },
    on: (ev, f) => raw.on?.(ev, f),
    off: (ev, f) => raw.off?.(ev, f),
  };
}
let chosen: WalletApp = "phantom";
const choose = (a: WalletApp) => { chosen = a; try { localStorage.setItem("ks.sol.walletApp", a); } catch { /* private mode */ } };
/** The connected wallet app's name, for the words on screen. */
export const wn = () => WALLET_APPS[chosen].name;
const installed = (a: WalletApp) => !!WALLET_APPS[a].get();
const phantom = (): Phantom | null => {
  const raw = WALLET_APPS[chosen].get();
  return raw ? adapt(chosen, raw) : null;
};
/** The wallet app hands back its own copy of PublicKey: use ours, so instanceof and equality checks hold. */
const own = (pk: { toString(): string }) => new PublicKey(pk.toString());
/** The fee payer had no SOL: Solana says "Simulation failed", or that it found no prior credit. */
const NO_SOL = () => `Your ${wn()} wallet needs a little SOL to pay the network fee. Get free devnet SOL at faucet.solana.com, then try again.`;
const noSol = (e: any) => /simulation failed|no record of a prior credit|insufficient (funds|lamports)/i.test(String(e?.message ?? e));
const cancelled = (e: any) => /reject|denied|cancel|declin/i.test(String(e?.message ?? e));

const NAV: { id: Page; label: string; icon: string }[] = [
  { id: "home", label: "Home", icon: "home" },
  { id: "agents", label: "Agents", icon: "bot" },
  { id: "activity", label: "Activity", icon: "activity" },
  { id: "staking", label: "Staking", icon: "lock" },
  { id: "settings", label: "Settings", icon: "settings" },
];
const TITLE: Record<Page, string> = { home: "Home", agents: "Agents", activity: "Activity", staking: "Staking", settings: "Settings" };
const pageFromHash = (): Page => {
  const h = location.hash.slice(1);
  return (NAV.some((n) => n.id === h) ? h : "home") as Page;
};

// ------------------------------------------------------------------ the app
export function SolanaApp() {
  const [cfg, setCfg] = useState<SolCfg | null>(null);
  const [cfgErr, setCfgErr] = useState(false);
  const [owner, setOwner] = useState<PublicKey | null>(null);
  const [trying, setTrying] = useState(true);
  const [wallets, setWallets] = useState<string[] | null>(null);
  const [wallet, setWalletState] = useState("");
  const [info, setInfo] = useState<SolWallet | null>(null);
  const [rawOps, setOps] = useState<SolOp[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [pend, setPend] = useState<Pend | null>(null);
  const [page, setPage] = useState<Page>(pageFromHash);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [gasNote, setGasNote] = useState("");
  const [theme, setTheme] = useState<Theme>(() => (ls.get("ks.appearance") as Theme) || "light");

  const loadCfg = useCallback(() => {
    setCfgErr(false);
    api<SolCfg>("/v1/sol/config").then(setCfg, () => setCfgErr(true));
  }, []);
  useEffect(loadCfg, [loadCfg]);

  // reconnect quietly if this site is already trusted in the wallet app
  useEffect(() => {
    const p = phantom();
    if (!p) {
      setTrying(false);
      return;
    }
    p.connect({ onlyIfTrusted: true }).then((r) => setOwner(own(r.publicKey)), () => {}).finally(() => setTrying(false));
  }, []);
  // switching account in the wallet app switches here too
  useEffect(() => {
    const p = phantom();
    const on = (pk: PublicKey | null) => {
      if (pk) setOwner(own(pk));
    };
    p?.on?.("accountChanged", on);
    return () => p?.off?.("accountChanged", on);
  }, []);

  // pages are in the address (#agents …), like on Base
  useEffect(() => {
    const on = () => setPage(pageFromHash());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  const go = useCallback((p: Page) => {
    if (location.hash !== `#${p}`) location.hash = p;
    setPage(p);
    window.scrollTo({ top: 0 });
  }, []);

  useEffect(() => {
    const el = document.documentElement;
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      if (theme === "dark" || (theme === "system" && mq.matches)) el.dataset.theme = "dark";
      else delete el.dataset.theme;
    };
    apply();
    ls.set("ks.appearance", theme);
    if (theme !== "system") return;
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

  const program = useMemo(() => {
    if (!cfg) return null;
    // only builds instructions: reads and sends go through the relay
    const dummy = { publicKey: PublicKey.default, signTransaction: async (t: any) => t, signAllTransactions: async (t: any) => t };
    return new Program(KILLSWITCH_SOLANA_IDL as any, new AnchorProvider(new Connection(cfg.rpc), dummy as any, {}));
  }, [cfg]);
  const usdc = cfg ? cfg.tokens.USDC ?? Object.values(cfg.tokens)[0] : null;
  const solTok = cfg?.tokens.SOL ?? null;
  // USD prices: USDC at 1, SOL at what the exchange gives for one now
  const [prices, setPrices] = useState<Record<string, number>>({ USDC: 1, cUSDC: 1 });
  useEffect(() => {
    if (!cfg?.dex || !solTok || !usdc) return;
    const load = () =>
      api<{ out: string }>(`/v1/sol/quote?sell=${solTok.mint}&buy=${usdc.mint}&amountIn=${10 ** solTok.decimals}`)
        .then((q) => setPrices({ USDC: 1, cUSDC: 1, SOL: Number(q.out) / 10 ** usdc.decimals }), () => {});
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [cfg]);

  const setWallet = useCallback((w: string) => {
    setWalletState(w);
    setInfo(null);
    setOps([]);
    ls.set("ks.sol.wallet", w);
  }, []);

  // the owner's wallets; the last one used opens
  useEffect(() => {
    if (!owner || !cfg) return;
    setWallets(null);
    api<{ wallets: string[] }>(`/v1/sol/wallets?owner=${owner.toBase58()}`).then(({ wallets }) => {
      setWallets(wallets);
      const last = ls.get("ks.sol.wallet");
      setWallet(wallets.includes(last) ? last : wallets[0] ?? "");
    }, () => setWallets([]));
    // testnet: a little SOL so the wallet app can pay the network fees
    setGasNote("");
    api<{ sent: boolean }>("/v1/sol/gas", { method: "POST", body: JSON.stringify({ address: owner.toBase58() }) }).then(
      (r) => setGasNote(r.sent ? `We've sent your ${wn()} a little test SOL for the network fee.` : ""),
      () => setGasNote("We couldn't send test SOL this time (one gift per person a day). If your wallet has none, get free devnet SOL at faucet.solana.com."),
    );
  }, [owner, cfg, setWallet]);

  const refresh = useCallback(async () => {
    if (!wallet) return;
    const [w, o] = await Promise.all([api<SolWallet>(`/v1/sol/wallets/${wallet}`), api<{ ops: SolOp[] }>(`/v1/sol/wallets/${wallet}/ops`)]);
    // older relays don't send "used" and "resetsAt": work them out from the cap and what's left
    const now = Math.floor(Date.now() / 1000);
    for (const ag of w.agents)
      for (const l of ag.limits) {
        l.used ??= (BigInt(l.maxPerPeriod) - BigInt(l.remaining)).toString();
        l.resetsAt ??= now + l.period;
      }
    setInfo(w);
    setOps(o.ops);
  }, [wallet]);
  useEffect(() => {
    if (!wallet) return;
    refresh().catch(() => {});
    const t = setInterval(() => refresh().catch(() => {}), 4000);
    return () => clearInterval(t);
  }, [wallet, refresh]);

  const ops = useMemo(() => rawOps.map((o) => ({ ...o, label: info?.agents.find((a) => a.id === o.agent_id)?.label ?? "Agent" })), [rawOps, info]);
  const held = useMemo(() => ops.filter((o) => o.status === "held"), [ops]);

  // ---- actions
  async function connect(app?: WalletApp) {
    if (app) choose(app);
    const p = phantom();
    if (!p) throw new Error(`${wn()} isn't installed in this browser.`);
    setOwner(own((await p.connect()).publicKey));
  }
  const disconnect = () => {
    phantom()?.disconnect().catch(() => {});
    ls.set("ks.sol.wallet", "");
    setOwner(null); setWallets(null); setWalletState(""); setInfo(null); setOps([]); setSheet(null); setPanel(null);
    toasts.show({ tone: "ok", title: "Disconnected", text: `${wn()} no longer shares its address with Killswitch here.` });
  };
  const clearPendSoon = () => setTimeout(() => setPend((x) => (x && x.stage !== "work" ? null : x)), 6000);

  /** Build, sign in the owner's wallet app, send through the relay. `also`: a second wallet of the owner's (Solflare)
   *  that signs first, for its own part (approving its own account). */
  async function run(label: string, ixs: () => Promise<TransactionInstruction[]>, done: string, title?: string, also?: { name: string; wallet: Phantom }) {
    const p = phantom();
    if (!p || !owner) return false;
    setBusy(label);
    setPend({ stage: "work", step: `Confirm in ${also?.name ?? wn()}` });
    try {
      const list = await ixs();
      const bh = await api<{ blockhash: string; lastValidBlockHeight: number }>("/v1/sol/blockhash");
      let tx = new Transaction({ feePayer: owner, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...list);
      if (also) {
        tx = await also.wallet.signTransaction(tx);
        setPend({ stage: "work", step: `Now confirm in ${wn()}` });
      }
      const signed = await p.signTransaction(tx);
      setPend({ stage: "work", step: "Confirming on Solana" });
      const r = await api<{ tx: string }>("/v1/sol/tx", { method: "POST", body: JSON.stringify({ tx: signed.serialize().toString("base64"), lastValidBlockHeight: bh.lastValidBlockHeight }) });
      setPend(null);
      toasts.show({ tone: "ok", title, text: done, action: { label: "View", run: () => window.open(SOL_EXPLORER("tx", r.tx), "_blank", "noopener") } });
      await refresh().catch(() => {});
      return true;
    } catch (e: any) {
      const no = cancelled(e);
      const text = no ? `You closed it in ${wn()}. Nothing was sent.` : noSol(e) ? NO_SOL() : e?.message ?? String(e);
      setPend({ stage: no ? "cancelled" : "failed", text });
      toasts.show({ tone: no ? "off" : "bad", title: no ? "Not signed" : "Didn't go through", text });
      return false;
    } finally {
      setBusy(null);
      clearPendSoon();
    }
  }

  async function createWallet() {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const address = walletPda(owner!, salt).toBase58();
    const ok = await run("Creating your protected wallet", async () => [
      await program!.methods.createWallet([...salt], new PublicKey(cfg!.guardian)).accounts({ owner: owner! } as any).instruction(),
    ], "Your protected wallet is ready.", "Protected wallet created");
    if (ok) {
      setWallets((w) => [...(w ?? []), address]);
      setWallet(address);
      go("home");
    }
  }

  async function faucet() {
    setBusy("Adding test USDC");
    try {
      const r = await api<{ sent: string }>("/v1/sol/faucet", { method: "POST", body: JSON.stringify({ wallet }) });
      toasts.show({ tone: "ok", title: "Test funds added", text: `${r.sent} is in your protected wallet. It has no value.` });
      await refresh();
    } catch (e: any) {
      toasts.show({ tone: "hold", title: "Test funds", text: e.message });
    } finally {
      setBusy(null);
    }
  }

  /** The agent's permission (and, for trading and auto-buy, its swap permission) as instructions. */
  async function grantIxs(f: GrantForm, agentId: Uint8Array, sessionKey: PublicKey) {
    const w = new PublicKey(wallet);
    const day = new BN(86400);
    const limits = [{ mint: new PublicKey(usdc!.mint), maxPerPeriod: new BN(toRaw(f.cap, usdc!.decimals).toString()), cosignAbove: new BN(toRaw(f.cosign, usdc!.decimals).toString()), period: day }];
    // trading may also sell SOL, up to its own daily cap
    if (f.kind === "trader" && solTok) {
      const c = new BN(toRaw(f.solCap || "0", solTok.decimals).toString());
      limits.push({ mint: new PublicKey(solTok.mint), maxPerPeriod: c, cosignAbove: c, period: day });
    }
    // pay-per-use pays x402 APIs, which ask for Circle's USDC: the same cap for it, where the network has it (as on Base)
    const cusdc = cfg!.tokens.CUSDC;
    if (f.kind === "api" && cusdc) limits.push({ ...limits[0], mint: new PublicKey(cusdc.mint) });
    const ixs = [
      await program!.methods.grant([...agentId], f.label.trim(), sessionKey, new BN(Math.floor(Date.now() / 1000) + Number(f.days) * 86400), limits).accounts({ owner: owner!, wallet: w } as any).instruction(),
    ];
    const swaps = KINDS.find((k) => k.id === f.kind)?.swaps;
    if (swaps && cfg!.dex && solTok) {
      const buy = f.kind === "trader" ? [new PublicKey(solTok.mint), new PublicKey(usdc!.mint)] : [new PublicKey(solTok.mint)];
      ixs.push(await program!.methods.setSwap([...agentId], new PublicKey(cfg!.dex.program), buy).accounts({ owner: owner!, wallet: w, swapRules: swapRulesPda(w, agentId) } as any).instruction());
    }
    return ixs;
  }
  const grantDone = (f: GrantForm) =>
    f.kind === "trader" ? `${f.label.trim()} can trade up to ${f.cap} ${usdc!.symbol} a day.` : f.kind === "autobuy" ? `${f.label.trim()} can buy SOL with up to ${f.cap} ${usdc!.symbol} a day.` : `${f.label.trim()} can spend up to ${f.cap} ${usdc!.symbol} a day.`;

  async function grant(f: GrantForm) {
    const key = Keypair.generate();
    const agentId = crypto.getRandomValues(new Uint8Array(32));
    const label = f.label.trim();
    const ok = await run(`Granting ${label}`, () => grantIxs(f, agentId, key.publicKey), grantDone(f), "Agent added");
    if (ok) {
      const c: Created = { label, agentId: hex(agentId), key: bs58.encode(key.secretKey), kind: f.kind };
      setSheet({ k: "connect", c });
    }
  }

  const BUSY: Record<string, string> = { pause: "Pausing", unpause: "Resuming", revoke: "Removing" };
  const DONE: Record<string, (l: string) => string> = {
    pause: (l) => `${l} is paused. It can't spend until you resume it.`,
    unpause: (l) => `${l} can spend again, inside its limits.`,
    revoke: (l) => `${l} no longer has access.`,
  };
  const agentTx = (name: "pause" | "unpause" | "revoke", a: SolAgent) =>
    run(`${BUSY[name]} ${a.label}`, async () => {
      const w = new PublicKey(wallet);
      const agent = new PublicKey(a.address);
      const accts = name === "pause" ? { signer: owner!, wallet: w, agent } : { owner: owner!, wallet: w, agent };
      return [await (program!.methods as any)[name]().accounts(accts).instruction()];
    }, DONE[name](a.label));

  const killAll = async () => {
    await run("Stopping every agent", async () => [await program!.methods.killAll().accounts({ owner: owner!, wallet: new PublicKey(wallet) } as any).instruction()], "Every agent is stopped. Their keys no longer work.", "Kill switch");
  };

  const withdraw = (symbol: string, amount: string) => {
    const t = cfg!.tokens[symbol] ?? usdc!;
    const mint = new PublicKey(t.mint);
    const w = new PublicKey(wallet);
    const to = getAssociatedTokenAddressSync(mint, owner!);
    return run(`Moving ${amount} ${t.symbol}`, async () => [
      createAssociatedTokenAccountIdempotentInstruction(owner!, to, owner!, mint),
      await program!.methods
        .ownerWithdraw(new BN(toRaw(amount, t.decimals).toString()))
        .accounts({ owner: owner!, wallet: w, vault: vaultPda(w), mint, from: getAssociatedTokenAddressSync(mint, vaultPda(w), true), to, tokenProgram: TOKEN_PROGRAM_ID } as any)
        .instruction(),
    ], `${amount} ${t.symbol} is in your ${wn()} wallet.`, "Withdrawn");
  };

  /** A second wallet of the owner's (Solflare, next to the login wallet), connected just to sign its own part. */
  async function secondWallet(app: WalletApp): Promise<{ name: string; wallet: Phantom; key: PublicKey } | null> {
    const raw = WALLET_APPS[app].get();
    if (!raw) {
      toasts.show({ tone: "bad", title: `${WALLET_APPS[app].name} isn't in this browser`, text: `Install ${WALLET_APPS[app].name}, set it to Devnet, then try again.` });
      return null;
    }
    const wallet = adapt(app, raw);
    const key = own((await wallet.connect()).publicKey);
    if (key.equals(owner!)) {
      toasts.show({ tone: "bad", title: "Same wallet", text: `That ${WALLET_APPS[app].name} account is your login wallet: choose "${wn()}" instead.` });
      return null;
    }
    return { name: WALLET_APPS[app].name, wallet, key };
  }

  /** Fund from your own wallet: the account it comes from approves the wallet's vault (the total), and the owner sets
   *  the daily limit, in one transaction. From the login wallet, or from a second wallet (Solflare, like Coinbase next
   *  to MetaMask on Base): then both sign. The money stays there until a payment needs it. */
  const setFunding = async (symbol: string, daily: string, total: string, from: "login" | "solflare" = "login") => {
    const t = cfg!.tokens[symbol === "cUSDC" ? "CUSDC" : symbol] ?? Object.values(cfg!.tokens).find((x) => x.symbol === symbol)!;
    const mint = new PublicKey(t.mint);
    const w = new PublicKey(wallet);
    const second = from === "solflare" ? await secondWallet("solflare").catch(() => null) : null;
    if (from === "solflare" && !second) return false;
    const holder = second?.key ?? owner!;
    const src = getAssociatedTokenAddressSync(mint, holder);
    const name = second?.name ?? wn();
    return run(`Letting your wallet top up from ${name} (${t.symbol})`, async () => [
      createAssociatedTokenAccountIdempotentInstruction(owner!, src, holder, mint),
      createApproveInstruction(src, vaultPda(w), holder, toRaw(total, t.decimals)),
      await program!.methods
        .setFunding(new BN(toRaw(daily, t.decimals).toString()), new BN(86_400))
        .accounts({ owner: owner!, wallet: w, mint, source: src } as any)
        .instruction(),
    ], `Up to ${daily} ${t.symbol} a day can now come from your ${name} when an agent needs it (${total} ${t.symbol} approved in total).`, "Funding on", second ?? undefined);
  };
  const removeFunding = async (symbol: string) => {
    const t = Object.values(cfg!.tokens).find((x) => x.symbol === symbol)!;
    const mint = new PublicKey(t.mint);
    const w = new PublicKey(wallet);
    const f = info?.funding?.find((x) => x.mint === t.mint);
    const holder = f?.sourceOwner ? new PublicKey(f.sourceOwner) : owner!;
    // from a second wallet: it revokes its own approve (if it's here); either way Killswitch stops pulling at once
    const second = holder.equals(owner!) ? null : await secondWallet("solflare").catch(() => null);
    const revoke = holder.equals(owner!) || second?.key.equals(holder);
    const name = holder.equals(owner!) ? wn() : "Solflare";
    return run(`Stopping top-ups from ${name} (${t.symbol})`, async () => [
      ...(revoke ? [createRevokeInstruction(f ? new PublicKey(f.source) : getAssociatedTokenAddressSync(mint, holder), holder)] : []),
      await program!.methods.removeFunding().accounts({ owner: owner!, wallet: w, funding: fundingPda(w, mint) } as any).instruction(),
    ], `Nothing more can be taken from your ${name} for ${t.symbol}.`, "Funding off", revoke && second ? second : undefined);
  };

  async function decide(op: SolOp, approve: boolean) {
    const p = phantom();
    if (!p) return false;
    setBusy(`decide-${op.id}`);
    setPend({ stage: "work", step: `Sign in ${wn()}` });
    try {
      const { signature } = await p.signMessage(new TextEncoder().encode(`Killswitch: ${approve ? "approve" : "deny"} operation ${op.id}`), "utf8");
      setPend({ stage: "work", step: approve ? "Sending the payment" : "Denying" });
      const r = await api<{ status: string; tx?: string }>(`/v1/sol/ops/${op.id}/decision`, { method: "POST", body: JSON.stringify({ approve, signature: hex(signature) }) });
      setPend(null);
      toasts.show(
        approve
          ? { tone: r.status === "confirmed" ? "ok" : "bad", title: r.status === "confirmed" ? "Approved and sent" : "Approved, not sent", text: r.status === "confirmed" ? `${op.label}'s payment went through.` : `It didn't go through (${r.status}).` }
          : { tone: "off", title: "Denied", text: "Nothing was sent." },
      );
      await refresh().catch(() => {});
      return true;
    } catch (e: any) {
      const no = cancelled(e);
      const text = no ? `You closed it in ${wn()}. Nothing changed.` : e.message;
      setPend({ stage: no ? "cancelled" : "failed", text });
      toasts.show({ tone: no ? "off" : "bad", title: "Not done", text });
      return false;
    } finally {
      setBusy(null);
      clearPendSoon();
    }
  }

  // the AI app's request opens as soon as there is a wallet to grant from
  const ready = !!info && !!owner;
  useEffect(() => {
    const id = sessionStorage.getItem(REQ_KEY);
    if (!ready || !id) return;
    api<ConnectReq & { network?: string }>(`/v1/remote/requests/${id}`).then(
      (req) => setSheet({ k: "connectApp", req }),
      (e) => {
        sessionStorage.removeItem(REQ_KEY);
        toasts.show({ tone: "hold", title: "AI app sign-in", text: e.message });
      },
    );
  }, [ready]);

  const signText = async (text: string) => hex((await phantom()!.signMessage(new TextEncoder().encode(text), "utf8")).signature);

  /** Connect an AI app: a new agent with the key made on the relay, then the owner's signature to hand it over. */
  async function grantForApp(req: ConnectReq, f: GrantForm) {
    let address: string;
    try {
      address = (await api<{ address: string }>(`/v1/sol/remote/requests/${req.id}/key`, { method: "POST" })).address;
    } catch (e: any) {
      toasts.show({ tone: "bad", title: "Can't connect", text: e.message });
      return;
    }
    const agentId = crypto.getRandomValues(new Uint8Array(32));
    const label = f.label.trim();
    const ok = await run(`Granting ${label}`, () => grantIxs(f, agentId, new PublicKey(address)), grantDone(f), "Agent added");
    if (!ok) return;
    setBusy(`Granting ${label}`);
    setPend({ stage: "work", step: `Sign in ${wn()} to connect ${req.client}` });
    try {
      const id = hex(agentId);
      const signature = await signText(`Killswitch: connect ${req.client} to agent ${id} on Solana wallet ${wallet} (request ${req.id})`);
      const r = await api<{ redirect: string }>(`/v1/sol/remote/requests/${req.id}/approve`, { method: "POST", body: JSON.stringify({ wallet, agentId: id, signature }) });
      sessionStorage.removeItem(REQ_KEY);
      setPend({ stage: "work", step: `Connected. Taking you back to ${req.client}` });
      location.href = r.redirect;
    } catch (e: any) {
      const no = cancelled(e);
      setPend({ stage: no ? "cancelled" : "failed", text: no ? `You closed it in ${wn()}. The agent exists, but ${req.client} isn't connected yet: sign again.` : e.message });
      setBusy(null);
      clearPendSoon();
    }
  }

  async function declineApp(req: ConnectReq) {
    sessionStorage.removeItem(REQ_KEY);
    setSheet(null);
    try {
      const r = await api<{ redirect: string }>(`/v1/remote/requests/${req.id}/deny`, { method: "POST" });
      location.href = r.redirect;
    } catch {
      toasts.show({ tone: "off", title: "Declined", text: `${req.client} was not connected.` });
    }
  }

  const guardianPaused = (a: SolAgent) => a.paused && ops.some((o) => o.agent_id === a.id && (o.status === "rejected" || o.source === "bypass"));

  // ---- screens
  const screen = () => {
    if (cfgErr) return <Unavailable onRetry={loadCfg} />;
    if (!cfg || trying || (owner && wallets === null)) return <Boot />;
    if (!owner || !wallet) return <Start owner={owner} busy={busy} gasNote={gasNote} onConnect={connect} onCreate={createWallet} onDisconnect={disconnect} />;

    const app: SolApp | null = info && usdc
      ? {
          cfg, usdc, owner, info, ops, held, busy, pend, wallets: wallets ?? [], wallet, theme,
          go, ask: setSheet, open: setPanel, decide, agentTx, grant, killAll, withdraw, faucet, createWallet, setWallet, disconnect, setTheme, guardianPaused,
          grantForApp, declineApp, signText, prices, sol: solTok, run, setFunding, removeFunding,
        }
      : null;
    const total = info && cfg ? Object.values(cfg.tokens).reduce((s, t) => s + units(info.balances[t.symbol] ?? "0", t.decimals) * (prices[t.symbol] ?? 0), 0) : null;
    return (
      <div className="app">
        <aside className="side">
          <Aurora kind="rail" />
          <div className="side-top">
            <a className="logo" href="#home" onClick={(e) => { e.preventDefault(); go("home"); }} aria-label="Killswitch home">
              <Logo />
            </a>
            <span className="net" title="Solana Devnet. Updates every few seconds.">
              <i aria-hidden="true" />
              Solana
            </span>
          </div>
          <WalletSwitch wallets={wallets ?? []} wallet={wallet} setWallet={setWallet} total={total} busy={busy} onCreate={createWallet} />
          <Nav page={page} go={go} held={held.length} />
          <div className="side-foot">
            <Account owner={owner} onDisconnect={disconnect} />
          </div>
        </aside>
        <main className="main">
          <div className="main-in">
            <Top page={page} go={go} owner={owner} wallets={wallets ?? []} wallet={wallet} setWallet={setWallet} busy={busy} onCreate={createWallet} onDisconnect={disconnect} />
            {!app ? <Skeleton /> : (
              <div className="page" key={page}>
                {page === "home" && <HomePage app={app} />}
                {page === "agents" && <AgentsPage app={app} />}
                {page === "activity" && <ActivityPage app={app} />}
                {page === "staking" && <SolStakingPage app={app} />}
                {page === "settings" && <SettingsPage app={app} />}
              </div>
            )}
          </div>
        </main>
        <Tabs page={page} go={go} held={held.length} />
        {app && <Flows app={app} sheet={sheet} panel={panel} />}
      </div>
    );
  };

  return (
    <>
      {screen()}
      <Toasts />
    </>
  );
}

// ------------------------------------------------------------------ the frame
function Nav({ page, go, held }: { page: Page; go: (p: Page) => void; held: number }) {
  const ref = useRef<HTMLElement>(null);
  const placed = useRef(false);
  const [at, setAt] = useState<{ y: number; h: number; move: boolean } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current?.querySelector<HTMLElement>(`[data-page="${page}"]`);
    if (!el) return;
    setAt({ y: el.offsetTop, h: el.offsetHeight, move: placed.current });
    placed.current = true;
  }, [page]);
  return (
    <nav className="nav" aria-label="Sections" ref={ref}>
      {at && <span className={`nav-mark ${at.move ? "is-moving" : ""}`} style={{ height: at.h, transform: `translate3d(0, ${at.y}px, 0)` }} aria-hidden="true" />}
      {NAV.map((n) => (
        <button key={n.id} type="button" data-page={n.id} className={`nav-i ${page === n.id ? "on" : ""}`} aria-current={page === n.id ? "page" : undefined} onClick={() => go(n.id)}>
          <Icon name={n.icon} size={17} />
          {n.label}
          {n.id === "activity" && held > 0 && <span className="count" aria-label={`${held} waiting for you`}>{held}</span>}
        </button>
      ))}
    </nav>
  );
}

function Tabs({ page, go, held }: { page: Page; go: (p: Page) => void; held: number }) {
  return (
    <nav className="tabs" aria-label="Sections">
      {NAV.map((n) => (
        <button key={n.id} type="button" className={`tab ${page === n.id ? "on" : ""}`} aria-current={page === n.id ? "page" : undefined} onClick={() => go(n.id)}>
          <Icon name={n.icon} size={20} />
          {n.label}
          {n.id === "activity" && held > 0 && <span className="count">{held}</span>}
        </button>
      ))}
    </nav>
  );
}

function Account({ owner, onDisconnect }: { owner: PublicKey; onDisconnect: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, open, () => setOpen(false));
  const a = owner.toBase58();
  return (
    <div className="acct" ref={ref}>
      {open && (
        <div className="menu up" role="menu" aria-label="Your wallet">
          <OwnerItems owner={owner} close={() => setOpen(false)} onDisconnect={onDisconnect} />
        </div>
      )}
      <button type="button" className="acct-btn" aria-haspopup="menu" aria-expanded={open} title={a} onClick={() => setOpen(!open)}>
        <Identicon address={idHex(a)} size={32} />
        <span className="acct-t">
          <b>{shortSol(a)}</b>
          <span>{wn()}</span>
        </span>
        <Icon name="updown" size={15} />
      </button>
    </div>
  );
}

function OwnerItems({ owner, head, close, onDisconnect }: { owner: PublicKey; head?: boolean; close: () => void; onDisconnect: () => void }) {
  const [copied, setCopied] = useState(false);
  const a = owner.toBase58();
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <>
      {head && (
        <div className="menu-h">
          <Identicon address={idHex(a)} size={28} />
          <span>
            <b>{shortSol(a)}</b>
            <span>{wn()} · Solana Devnet</span>
          </span>
        </div>
      )}
      <button type="button" role="menuitem" className="menu-i add" onClick={() => navigator.clipboard?.writeText(a).then(() => setCopied(true), () => {})}>
        <Icon name={copied ? "check" : "copy"} size={15} /> {copied ? "Copied" : "Copy address"}
      </button>
      <a role="menuitem" className="menu-i add" href={SOL_EXPLORER("address", a)} target="_blank" rel="noopener noreferrer" onClick={close}>
        <Icon name="external" size={15} /> View on explorer
      </a>
      <button type="button" role="menuitem" className="menu-i add" onClick={() => { close(); switchToBase(); }}>
        <Icon name="globe" size={15} /> Switch to Base
      </button>
      <a role="menuitem" className="menu-i add" href={HOME_URL}>
        <Icon name="globe" size={15} /> Killswitch website
      </a>
      <div className="menu-sep" />
      <button type="button" role="menuitem" className="menu-i add bad" onClick={() => { close(); onDisconnect(); }}>
        <Icon name="power" size={15} /> Disconnect
      </button>
    </>
  );
}

function WalletSwitch({ wallets, wallet, setWallet, busy, onCreate, total, compact, extra }: {
  wallets: string[]; wallet: string; setWallet: (w: string) => void; busy: string | null; onCreate: () => void;
  total?: number | null; compact?: boolean; extra?: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, open, () => setOpen(false));
  const i = wallets.indexOf(wallet);
  return (
    <div className={`wsw ${compact ? "compact" : ""}`} ref={ref}>
      {compact ? (
        <button type="button" className="wsw-chip" aria-haspopup="menu" aria-expanded={open} aria-label={`Protected wallet ${shortSol(wallet)}`} onClick={() => setOpen(!open)}>
          <Sq s="ok" />
          <b>{shortSol(wallet)}</b>
          <Icon name="down" size={14} />
        </button>
      ) : (
        <button type="button" className="wsw-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="lbl">Protected wallet</span>
          <span className="wsw-r">
            {wallets.length > 1 && <span className="wsw-n" aria-label={`wallet ${i + 1} of ${wallets.length}`}>{i + 1}/{wallets.length}</span>}
            <Icon name="down" size={16} />
          </span>
          <b className="wsw-bal">{total == null ? <span className="wsw-skel" /> : <Tween value={total} format={(n) => usd(n)} />}</b>
          <span className="wsw-a" title={wallet}>{shortSol(wallet)}</span>
        </button>
      )}
      {open && (
        <div className="menu" role="menu">
          {wallets.map((a, k) => (
            <button key={a} type="button" role="menuitemradio" aria-checked={a === wallet} className={`menu-i ${a === wallet ? "on" : ""}`} onClick={() => { setWallet(a); setOpen(false); }}>
              <Sq s="ok" />
              {shortSol(a)}
              <span className="k">Wallet {k + 1}</span>
            </button>
          ))}
          <div className="menu-sep" />
          <button type="button" role="menuitem" className="menu-i add" disabled={!!busy} onClick={() => { setOpen(false); onCreate(); }}>
            <Icon name="plus" size={15} /> Create another wallet
          </button>
          {extra && (
            <>
              <div className="menu-sep" />
              {extra(() => setOpen(false))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Top({ page, go, owner, wallets, wallet, setWallet, busy, onCreate, onDisconnect }: {
  page: Page; go: (p: Page) => void; owner: PublicKey; wallets: string[]; wallet: string; setWallet: (w: string) => void;
  busy: string | null; onCreate: () => void; onDisconnect: () => void;
}) {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 4);
    on();
    addEventListener("scroll", on, { passive: true });
    return () => removeEventListener("scroll", on);
  }, []);
  return (
    <header className="top" data-scrolled={scrolled ? "" : undefined}>
      <a className="logo m-logo" href="#home" onClick={(e) => { e.preventDefault(); go("home"); }} aria-label="Killswitch home">
        <Logo />
      </a>
      <h1>{TITLE[page]}</h1>
      <div className="top-r">
        <span className="chip net" title="Solana Devnet">
          <Sq s="ok" />
          Solana Devnet
        </span>
        <div className="m-wallet">
          <WalletSwitch
            compact wallets={wallets} wallet={wallet} setWallet={setWallet} busy={busy} onCreate={onCreate}
            extra={(close) => <OwnerItems head owner={owner} close={close} onDisconnect={onDisconnect} />}
          />
        </div>
      </div>
    </header>
  );
}

// ------------------------------------------------------------------ before the app
function Unavailable({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="screen">
      <div className="screen-in">
        <St s="bad">Solana unavailable</St>
        <h1>Can't reach Killswitch on Solana.</h1>
        <p>The relay didn't answer for Solana. Try again in a minute, or use Killswitch on Base.</p>
        <Btn kind="ink" arrow="→" onClick={onRetry}>Try again</Btn>
        <button type="button" className="link" onClick={switchToBase}>Use Base instead</button>
      </div>
    </div>
  );
}

/** The two steps before the app: connect the wallet app (Phantom or Solflare), create the protected wallet. Same layout as on Base. */
function Start({ owner, busy, gasNote, onConnect, onCreate, onDisconnect }: {
  owner: PublicKey | null; busy: string | null; gasNote: string; onConnect: (app: WalletApp) => Promise<void>; onCreate: () => void; onDisconnect: () => void;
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
          <p className="lead">Give any AI agent a wallet on Solana with hard limits. The Killswitch program enforces them, a guardian watches every move, and one tap stops everything.</p>
        </div>
        <ul className="ticks">
          <li><Sq /> Your keys stay in {wn()}. Agents get their own limited key.</li>
          <li><Sq /> Daily caps the agent can't exceed, even if it's hacked.</li>
          <li><Sq /> One button to stop every agent at once.</li>
        </ul>
      </div>
      <div className="onb-r">
        <div className="onb-card" key={step}>
          <Steps n={step} labels={["Connect wallet", "Protected wallet", "First agent"]} />
          {step === 1 && <ConnectWallet onConnect={onConnect} />}
          {step === 2 && (
            <>
              <h2>Create your protected wallet</h2>
              <p>A wallet on Solana, owned by your {wn()} wallet. You move in only what your agents should be able to use.</p>
              <div className="owned">
                <Identicon address={idHex(owner!.toBase58())} size={34} />
                <span className="owned-t">
                  <b title={owner!.toBase58()}>{shortSol(owner!.toBase58())}</b>
                  <span>{wn()} · Solana Devnet</span>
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
              <Btn kind="ink" size="lg" full arrow="→" busy={busy ? `Confirm in ${wn()}` : null} onClick={onCreate}>Create protected wallet</Btn>
              <p className="muted onb-fine">One signature with {wn()} on Solana Devnet. {gasNote}</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ConnectWallet({ onConnect }: { onConnect: (app: WalletApp) => Promise<void> }) {
  const [wait, setWait] = useState<WalletApp | null>(null);
  const [bad, setBad] = useState<WalletApp | null>(null);
  const [err, setErr] = useState("");
  // log in with Phantom; Solflare is a second wallet to fund from (Settings), like Coinbase next to MetaMask on Base
  const apps: WalletApp[] = ["phantom"];
  const have = apps.filter(installed);
  const go = async (a: WalletApp) => {
    setWait(a);
    setBad(null);
    setErr("");
    try {
      await onConnect(a);
    } catch (e: any) {
      setBad(a);
      const n = WALLET_APPS[a].name;
      setErr(cancelled(e) ? `Closed in ${n}. Try again when you're ready.` : e?.message ?? `${n} didn't connect.`);
    } finally {
      setWait(null);
    }
  };
  return (
    <>
      <h2>Connect your wallet</h2>
      <p>It becomes the master key: only it can change limits, approve payments or stop agents.</p>
      {have.length ? (
        <ul className="wl" aria-label="Wallets in this browser">
          {have.map((a) => (
            <li key={a}>
              <button type="button" className={`wl-i ${wait === a ? "is-account" : ""} ${bad === a ? "is-bad" : ""}`} disabled={!!wait} aria-busy={wait === a} onClick={() => go(a)}>
                <span className="wl-ic"><Icon name="wallet" size={18} /></span>
                <span className="wl-t">
                  <b>{WALLET_APPS[a].name}</b>
                  <span className="lbl">{wait === a ? `Confirm in ${WALLET_APPS[a].name}` : bad === a ? "Didn't connect" : "Installed"}</span>
                </span>
                <span className="wl-r">{wait === a ? <Px /> : <Icon name="chevron" size={16} />}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="wl-none">
          <Sq s="off" lg />
          <b>Phantom isn't in this browser</b>
          <p>Install Phantom, then come back to this page. Your wallet stays yours: Killswitch only asks it to sign.</p>
          <div className="wl-get">
            {apps.map((a) => (
              <a key={a} href={WALLET_APPS[a].url} target="_blank" rel="noopener">
                Get {WALLET_APPS[a].name} <Icon name="external" size={13} />
              </a>
            ))}
          </div>
          <button type="button" className="wl-again" onClick={() => location.reload()}>
            I've installed it: look again
          </button>
        </div>
      )}
      {have.length > 0 && have.length < apps.length && (
        <p className="muted wl-note">
          Also works with{" "}
          {apps.filter((a) => !installed(a)).map((a) => (
            <a key={a} href={WALLET_APPS[a].url} target="_blank" rel="noopener">{WALLET_APPS[a].name}</a>
          ))}
          .
        </p>
      )}
      {err && (
        <p className="wl-err" role="alert">
          <Sq s="bad" />
          {err}
        </p>
      )}
      <p className="muted wl-note">
        This is Solana <b>Devnet</b> (test money). In Phantom: Settings → Developer Settings → turn on <b>Testnet Mode</b> and pick <b>Solana Devnet</b>.
      </p>
      <p className="muted wl-note">
        On Base?{" "}
        <button type="button" className="link" onClick={switchToBase}>
          Use Killswitch on Base →
        </button>
      </p>
    </>
  );
}
