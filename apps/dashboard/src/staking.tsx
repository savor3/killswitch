// Staking and guardian bonds ($KILL): stake and earn, leave after the delay; bond as a guardian, leave after the delay.
// Testnet only for now (Base Sepolia), on the placeholder rules until the team decides them.
import { useEffect, useState, type ReactNode } from "react";
import { createPublicClient, formatUnits, http, maxUint256, parseUnits, type Address } from "viem";
import { GuardianRegistryAbi, KillStakingAbi, MultisigSlasherAbi } from "../../../token/abi";
import kill from "../../../token/kill-testnet.json";
import deployment from "../../../token/staking-testnet.json";
import type { App } from "./App";
import { Btn, Empty, St } from "./kit";
import { Kv as Row } from "./pages";
import { chainOf, short } from "./lib";

const ERC20 = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

const KILL = kill.home as Address;
const STAKING = deployment.staking as Address;
const REGISTRY = deployment.registry as Address;
const SLASHER = deployment.slasher as Address;
const CHAIN = 84532;

type State = {
  wallet: bigint; staked: bigint; earned: bigint; pending: bigint; readyAt: number;
  totalStaked: bigint; rate: bigint; periodFinish: number; unstakeDelay: number;
  bond: bigint; bondAmount: bigint; approved: boolean; exitReadyAt: number; openCases: number; active: boolean;
  openToAll: boolean; withdrawDelay: number; cases: { id: number; bps: number; executableAt: number; status: number; evidence: string }[];
};

const K = (v: bigint) => `${Number(formatUnits(v, 18)).toLocaleString("en-US", { maximumFractionDigits: 4 })} KILL`;
const wait = (until: number, now: number) => {
  const s = Math.max(0, until - now);
  return s >= 86400 ? `${Math.ceil(s / 86400)} days` : s >= 3600 ? `${Math.ceil(s / 3600)} h` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};
const dur = (s: number) => (s >= 86400 ? `${s / 86400} days` : s >= 3600 ? `${s / 3600} hours` : s >= 60 ? `${s / 60} minutes` : `${s} seconds`);

export function StakingPage({ app }: { app: App }) {
  const { cfg, owner } = app;
  const me = owner.address;
  const [s, setS] = useState<State | null>(null);
  const [err, setErr] = useState("");
  const [now, setNow] = useState(Math.floor(Date.now() / 1000));
  const [stakeAmt, setStakeAmt] = useState("1000");
  const [unstakeAmt, setUnstakeAmt] = useState("");
  const pub = createPublicClient({ chain: chainOf(cfg), transport: http(cfg.rpc) });

  const load = async () => {
    try {
      const rd = (address: Address, abi: any, functionName: string, args: unknown[] = []) => pub.readContract({ address, abi, functionName, args } as any) as Promise<any>;
      const [wallet, staked, earned, pend, totalStaked, rate, periodFinish, unstakeDelay, g, bondAmount, active, openToAll, withdrawDelay, nCases] = await Promise.all([
        rd(KILL, ERC20, "balanceOf", [me]), rd(STAKING, KillStakingAbi, "stakedOf", [me]), rd(STAKING, KillStakingAbi, "earned", [me]),
        rd(STAKING, KillStakingAbi, "pending", [me]), rd(STAKING, KillStakingAbi, "totalStaked"), rd(STAKING, KillStakingAbi, "rewardRate"),
        rd(STAKING, KillStakingAbi, "periodFinish"), rd(STAKING, KillStakingAbi, "unstakeDelay"),
        rd(REGISTRY, GuardianRegistryAbi, "guardians", [me]), rd(REGISTRY, GuardianRegistryAbi, "bondAmount"), rd(REGISTRY, GuardianRegistryAbi, "isActive", [me]),
        rd(REGISTRY, GuardianRegistryAbi, "openToAll"), rd(REGISTRY, GuardianRegistryAbi, "withdrawDelay"), rd(SLASHER, MultisigSlasherAbi, "casesCount"),
      ]);
      const cases: State["cases"] = [];
      for (let i = 0; i < Number(nCases); i++) {
        const c = await rd(SLASHER, MultisigSlasherAbi, "cases", [BigInt(i)]);
        if ((c[0] as string).toLowerCase() === me.toLowerCase()) cases.push({ id: i, bps: Number(c[1]), executableAt: Number(c[2]), status: Number(c[3]), evidence: c[6] });
      }
      setS({
        wallet, staked, earned, pending: pend[0], readyAt: Number(pend[1]), totalStaked, rate, periodFinish: Number(periodFinish), unstakeDelay: Number(unstakeDelay),
        bond: g[0], exitReadyAt: Number(g[1]), approved: g[2], openCases: Number(g[3]), bondAmount, active, openToAll, withdrawDelay: Number(withdrawDelay), cases,
      });
      setErr("");
    } catch (e: any) {
      setErr(e?.shortMessage ?? e?.message ?? "could not read the staking contracts");
    }
  };
  useEffect(() => {
    load();
    const t = setInterval(() => {
      setNow(Math.floor(Date.now() / 1000));
    }, 1000);
    const r = setInterval(load, 8000); // rewards grow every second; re-read every few
    return () => {
      clearInterval(t);
      clearInterval(r);
    };
  }, [me]);

  if (cfg.chainId !== CHAIN) return <Page><Empty title="Staking isn't on this network yet" text="It runs on Base Sepolia (testnet) for now." /></Page>;
  if (owner.kind !== "browser") return <Page><Empty title="Connect MetaMask" text="Staking uses your own wallet's $KILL." /></Page>;
  if (!s) return <Page><p className="fine">{err || "Loading…"}</p></Page>;

  // after a transaction: read again
  const run = async (label: string, address: Address, abi: any, fn: string, args: unknown[], text: string) => {
    const ok = await app.ownerTx(label, address, abi, fn, args, { text });
    await load();
    return ok;
  };
  /** Spending $KILL needs an allowance for the contract first: one MetaMask signature, then the action. */
  const withAllowance = async (spender: Address, amount: bigint) => {
    const a = (await pub.readContract({ address: KILL, abi: ERC20, functionName: "allowance", args: [me, spender] })) as bigint;
    if (a >= amount) return true;
    return app.ownerTx(`Allowing the ${spender === STAKING ? "staking" : "guardian"} contract to take your KILL`, KILL, ERC20, "approve", [spender, maxUint256], {
      text: "Allowed. Now confirm the second signature.",
    });
  };

  const stake = async () => {
    const amt = parseUnits(stakeAmt || "0", 18);
    if (amt <= 0n || amt > s.wallet) return;
    if (!(await withAllowance(STAKING, amt))) return;
    await run(`Staking ${stakeAmt} KILL`, STAKING, KillStakingAbi, "stake", [amt], `${stakeAmt} KILL staked. Rewards start now.`);
  };
  const claim = () => run("Claiming rewards", STAKING, KillStakingAbi, "claim", [], "Rewards sent to your wallet.");
  const requestUnstake = () => {
    const amt = parseUnits(unstakeAmt || "0", 18);
    if (amt <= 0n || amt > s.staked) return;
    return run(`Unstaking ${unstakeAmt} KILL`, STAKING, KillStakingAbi, "requestUnstake", [amt], `Unstake requested. Withdraw after ${dur(s.unstakeDelay)}.`);
  };
  const withdraw = () => run("Withdrawing unstaked KILL", STAKING, KillStakingAbi, "withdraw", [], "Your KILL is back in your wallet.");
  const bond = async () => {
    const need = s.bondAmount > s.bond ? s.bondAmount - s.bond : 0n;
    if (need === 0n || need > s.wallet) return;
    if (!(await withAllowance(REGISTRY, need))) return;
    await run(`Bonding ${K(need)}`, REGISTRY, GuardianRegistryAbi, "bond", [me, need], "Bonded. You're an active guardian.");
  };
  const exit = () => run("Asking to leave as a guardian", REGISTRY, GuardianRegistryAbi, "requestExit", [], `You're no longer active. Withdraw your bond after ${dur(s.withdrawDelay)}.`);
  const withdrawBond = () => run("Withdrawing your bond", REGISTRY, GuardianRegistryAbi, "withdraw", [], "Your bond is back in your wallet.");

  const perDay = s.periodFinish > now ? s.rate * 86400n : 0n;
  const yourShare = s.totalStaked > 0n ? Number((s.staked * 10000n) / s.totalStaked) / 100 : 0;
  const leaveReady = s.pending > 0n && now >= s.readyAt;
  const bondReady = s.exitReadyAt > 0 && now >= s.exitReadyAt;

  return (
    <Page>
      <p className="fine">
        Testnet (Base Sepolia) with test $KILL. The numbers below (rewards, waiting times, bond size) are placeholders until the team decides them.
      </p>

      <Card title="Staking" text={`Lock $KILL, earn a share of the reward pool by how much you lock. Leaving: ask, wait ${dur(s.unstakeDelay)}, withdraw. Staking can't be slashed.`}>
        <div className="group kvs">
          <Row k="In your wallet">{K(s.wallet)}</Row>
          <Row k="Staked">{K(s.staked)}{s.totalStaked > 0n ? ` · ${yourShare}% of all staked` : ""}</Row>
          <Row k="Rewards earned">
            <b>{K(s.earned)}</b>
            <Btn kind="ghost" size="sm" disabled={!!app.busy || s.earned === 0n} onClick={claim}>Claim</Btn>
          </Row>
          <Row k="Reward pool">{perDay > 0n ? `${K(perDay)} a day, shared by all stakers · until ${new Date(s.periodFinish * 1000).toLocaleString()}` : "no rewards running right now"}</Row>
          {s.pending > 0n && (
            <Row k="Leaving">
              {K(s.pending)} · {leaveReady ? "ready" : `ready in ${wait(s.readyAt, now)}`}
              <Btn kind="ghost" size="sm" disabled={!!app.busy || !leaveReady} onClick={withdraw}>Withdraw</Btn>
            </Row>
          )}
        </div>
        <div className="acts">
          <input type="text" inputMode="decimal" value={stakeAmt} onChange={(e) => setStakeAmt(e.target.value.replace(/[^0-9.]/g, ""))} style={{ width: "8em" }} aria-label="Amount to stake" />
          <Btn kind="ink" size="sm" disabled={!!app.busy || !(Number(stakeAmt) > 0) || parseUnits(stakeAmt || "0", 18) > s.wallet} onClick={stake}>Stake</Btn>
          {s.staked > 0n && (
            <>
              <input type="text" inputMode="decimal" placeholder={formatUnits(s.staked, 18)} value={unstakeAmt} onChange={(e) => setUnstakeAmt(e.target.value.replace(/[^0-9.]/g, ""))} style={{ width: "8em" }} aria-label="Amount to unstake" />
              <Btn kind="grey" size="sm" disabled={!!app.busy || !(Number(unstakeAmt) > 0)} onClick={requestUnstake}>Unstake</Btn>
            </>
          )}
        </div>
      </Card>

      <Card
        title="Guardian bond"
        text={`A guardian locks a bond of ${K(s.bondAmount)} to be listed as active. If it approves something it shouldn't, part of the bond can be taken (slashing), after a case it can answer. Leaving: ask, wait ${dur(s.withdrawDelay)}, withdraw; not while a case is open.`}
      >
        <div className="group kvs">
          <Row k="Status">
            <St s={s.active ? "ok" : s.exitReadyAt ? "hold" : "off"}>
              {s.active ? "Active guardian" : s.exitReadyAt ? "Leaving" : s.bond > 0n ? "Bonded, not active" : "Not a guardian"}
            </St>
          </Row>
          <Row k="Allowed to bond">{s.openToAll ? "anyone can" : s.approved ? "yes (approved)" : "no: only approved guardians"}</Row>
          <Row k="Your bond">{K(s.bond)} of {K(s.bondAmount)}</Row>
          {s.exitReadyAt > 0 && (
            <Row k="Leaving">
              {s.openCases > 0 ? "on hold: a case is open" : bondReady ? "ready" : `ready in ${wait(s.exitReadyAt, now)}`}
              <Btn kind="ghost" size="sm" disabled={!!app.busy || !bondReady || s.openCases > 0} onClick={withdrawBond}>Withdraw bond</Btn>
            </Row>
          )}
          {s.cases.map((c) => (
            <Row key={c.id} k={`Case #${c.id}`}>
              {["", "open", "dropped", "carried out"][c.status]} · {c.bps / 100}% of the bond
              {c.status === 1 ? ` · ${now >= c.executableAt ? "can be carried out now" : `window ends in ${wait(c.executableAt, now)}`}` : ""}
            </Row>
          ))}
        </div>
        <div className="acts">
          {!s.exitReadyAt && s.bond < s.bondAmount && (
            <Btn kind="ink" size="sm" disabled={!!app.busy || !(s.openToAll || s.approved) || s.bondAmount - s.bond > s.wallet} onClick={bond}>
              Bond {K(s.bondAmount - s.bond)}
            </Btn>
          )}
          {s.bond > 0n && !s.exitReadyAt && <Btn kind="grey" size="sm" disabled={!!app.busy} onClick={exit}>Leave as guardian</Btn>}
        </div>
        {!s.openToAll && !s.approved && <p className="fine">On testnet, ask the Killswitch team to approve your address ({short(me)}) to try bonding.</p>}
      </Card>
    </Page>
  );
}

function Page({ children }: { children: ReactNode }) {
  return (
    <div>
      <div className="page-h">
        <h1>Staking</h1>
      </div>
      {children}
    </div>
  );
}

function Card({ title, text, children }: { title: string; text: string; children: ReactNode }) {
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
