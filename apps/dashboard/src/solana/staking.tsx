// Staking and guardian bonds ($KILL) on Solana, the same page as on Base (../staking.tsx): stake and earn, leave after
// the delay; bond as a guardian, leave after the delay. The owner's wallet (Phantom, Solflare) signs; the relay reads the state and sends the
// transactions. Testnet (devnet) for now, on the placeholder rules until the team decides them.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AnchorProvider, BN, Program } from "@anchor-lang/core";
import { Connection, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { KS_KILL_IDL } from "../../../../shared/solana";
import { Btn, Empty, St } from "../kit";
import { Kv as Row } from "../pages";
import { api } from "../lib";
import { shortSol, toRaw, type SolApp } from "./types";

type State = {
  programId: string; mint: string; decimals: number; pool: string; registry: string; poolVault: string; bondVault: string; now: number;
  wallet: string; staked: string; earned: string; pending: string; readyAt: number;
  totalStaked: string; rewardRate: string; periodFinish: number; unstakeDelay: number;
  bond: string; bondAmount: string; approved: boolean; exitReadyAt: number; openCases: number; active: boolean;
  openToAll: boolean; withdrawDelay: number; cases: { id: number; bps: number; executableAt: number; status: number; evidence: string }[];
};

const wait = (until: number, now: number) => {
  const s = Math.max(0, until - now);
  return s >= 86400 ? `${Math.ceil(s / 86400)} days` : s >= 3600 ? `${Math.ceil(s / 3600)} h` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};
const dur = (s: number) => (s >= 86400 ? `${s / 86400} days` : s >= 3600 ? `${s / 3600} hours` : s >= 60 ? `${s / 60} minutes` : `${s} seconds`);

export function SolStakingPage({ app }: { app: SolApp }) {
  const me = app.owner;
  const [s, setS] = useState<State | null>(null);
  const [err, setErr] = useState("");
  const [now, setNow] = useState(Math.floor(Date.now() / 1000));
  const [stakeAmt, setStakeAmt] = useState("1000");
  const [unstakeAmt, setUnstakeAmt] = useState("");
  const program = useMemo(() => {
    if (!app.cfg.staking) return null;
    const dummy = { publicKey: PublicKey.default, signTransaction: async (t: any) => t, signAllTransactions: async (t: any) => t };
    return new Program({ ...(KS_KILL_IDL as any), address: app.cfg.staking.programId }, new AnchorProvider(new Connection(app.cfg.rpc), dummy as any, {}));
  }, [app.cfg]);

  const load = async () => {
    try {
      setS(await api<State>(`/v1/sol/staking?owner=${me.toBase58()}`));
      setErr("");
    } catch (e: any) {
      setErr(e?.message ?? "could not read staking");
    }
  };
  useEffect(() => {
    if (!program) return;
    load();
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    const r = setInterval(load, 8000); // rewards grow every second; re-read every few
    return () => {
      clearInterval(t);
      clearInterval(r);
    };
  }, [me.toBase58(), program]);

  if (!program) return <Page><Empty title="Staking isn't on this network yet" text="$KILL staking runs on Solana devnet." /></Page>;
  if (!s) return <Page><p className="fine">{err || "Loading…"}</p></Page>;

  const D = s.decimals;
  const K = (v: string | bigint) => `${(Number(v) / 10 ** D).toLocaleString("en-US", { maximumFractionDigits: 4 })} KILL`;
  const mint = new PublicKey(s.mint);
  const mine = getAssociatedTokenAddressSync(mint, me);
  const pool = new PublicKey(s.pool), registry = new PublicKey(s.registry);
  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const stakePda = pda(Buffer.from("stake"), pool.toBuffer(), me.toBuffer());
  const guardianPda = pda(Buffer.from("guardian"), registry.toBuffer(), me.toBuffer());
  const m = program.methods as any;
  const common = { mint, tokenProgram: TOKEN_PROGRAM_ID };
  // paying out to the person's own KILL account: made first if it doesn't exist yet (the owner's wallet pays its rent)
  const ensureMine = () => createAssociatedTokenAccountIdempotentInstruction(me, mine, me, mint);
  const run = async (label: string, ixs: () => Promise<TransactionInstruction[]>, done: string) => {
    const ok = await app.run(label, ixs, done);
    await load();
    return ok;
  };

  const wallet = BigInt(s.wallet), staked = BigInt(s.staked), pending = BigInt(s.pending), bond = BigInt(s.bond), bondAmount = BigInt(s.bondAmount);
  const stake = () => {
    const amt = toRaw(stakeAmt || "0", D);
    if (amt <= 0n || amt > wallet) return;
    return run(`Staking ${stakeAmt} KILL`, async () => [
      await m.stake(new BN(amt.toString())).accounts({ owner: me, pool, stake: stakePda, from: mine, vault: new PublicKey(s.poolVault), systemProgram: SystemProgram.programId, ...common }).instruction(),
    ], `${stakeAmt} KILL staked. Rewards start now.`);
  };
  const moveAccounts = { owner: me, pool, stake: stakePda, vault: new PublicKey(s.poolVault), to: mine, ...common };
  const claim = () => run("Claiming rewards", async () => [ensureMine(), await m.claim().accounts(moveAccounts).instruction()], "Rewards sent to your wallet.");
  const requestUnstake = () => {
    const amt = toRaw(unstakeAmt || "0", D);
    if (amt <= 0n || amt > staked) return;
    return run(`Unstaking ${unstakeAmt} KILL`, async () => [await m.requestUnstake(new BN(amt.toString())).accounts({ owner: me, pool, stake: stakePda }).instruction()], `Unstake requested. Withdraw after ${dur(s.unstakeDelay)}.`);
  };
  const withdraw = () => run("Withdrawing unstaked KILL", async () => [ensureMine(), await m.withdraw().accounts(moveAccounts).instruction()], "Your KILL is back in your wallet.");
  const doBond = () => {
    const need = bondAmount > bond ? bondAmount - bond : 0n;
    if (need === 0n || need > wallet) return;
    return run(`Bonding ${K(need)}`, async () => [
      await m.bond(new BN(need.toString())).accounts({ payer: me, registry, guardianKey: me, guardian: guardianPda, from: mine, vault: new PublicKey(s.bondVault), systemProgram: SystemProgram.programId, ...common }).instruction(),
    ], "Bonded. You're an active guardian.");
  };
  const exit = () => run("Asking to leave as a guardian", async () => [await m.requestExit().accounts({ signer: me, registry, guardian: guardianPda }).instruction()], `You're no longer active. Withdraw your bond after ${dur(s.withdrawDelay)}.`);
  const withdrawBond = () => run("Withdrawing your bond", async () => [
    ensureMine(), await m.withdrawBond().accounts({ signer: me, registry, guardian: guardianPda, vault: new PublicKey(s.bondVault), to: mine, ...common }).instruction(),
  ], "Your bond is back in your wallet.");

  const perDay = s.periodFinish > now ? BigInt(s.rewardRate) * 86400n : 0n;
  const total = BigInt(s.totalStaked);
  const yourShare = total > 0n ? Number((staked * 10000n) / total) / 100 : 0;
  const leaveReady = pending > 0n && now >= s.readyAt;
  const bondReady = s.exitReadyAt > 0 && now >= s.exitReadyAt;

  return (
    <Page>
      <p className="fine">
        Solana devnet with test $KILL (the same KILL as on Base, moved here through LayerZero). The numbers below (rewards, waiting times, bond size) are
        placeholders until the team decides them.
      </p>

      <Card title="Staking" text={`Lock $KILL, earn a share of the reward pool by how much you lock. Leaving: ask, wait ${dur(s.unstakeDelay)}, withdraw. Staking can't be slashed.`}>
        <div className="group kvs">
          <Row k="In your wallet">{K(wallet)}</Row>
          <Row k="Staked">{K(staked)}{total > 0n ? ` · ${yourShare}% of all staked` : ""}</Row>
          <Row k="Rewards earned">
            <b>{K(s.earned)}</b>
            <Btn kind="ghost" size="sm" disabled={!!app.busy || BigInt(s.earned) === 0n} onClick={claim}>Claim</Btn>
          </Row>
          <Row k="Reward pool">{perDay > 0n ? `${K(perDay)} a day, shared by all stakers · until ${new Date(s.periodFinish * 1000).toLocaleString()}` : "no rewards running right now"}</Row>
          {pending > 0n && (
            <Row k="Leaving">
              {K(pending)} · {leaveReady ? "ready" : `ready in ${wait(s.readyAt, now)}`}
              <Btn kind="ghost" size="sm" disabled={!!app.busy || !leaveReady} onClick={withdraw}>Withdraw</Btn>
            </Row>
          )}
        </div>
        <div className="acts">
          <input type="text" inputMode="decimal" value={stakeAmt} onChange={(e) => setStakeAmt(e.target.value.replace(/[^0-9.]/g, ""))} style={{ width: "8em" }} aria-label="Amount to stake" />
          <Btn kind="ink" size="sm" disabled={!!app.busy || !(Number(stakeAmt) > 0) || toRaw(stakeAmt || "0", D) > wallet} onClick={stake}>Stake</Btn>
          {staked > 0n && (
            <>
              <input type="text" inputMode="decimal" placeholder={String(Number(staked) / 10 ** D)} value={unstakeAmt} onChange={(e) => setUnstakeAmt(e.target.value.replace(/[^0-9.]/g, ""))} style={{ width: "8em" }} aria-label="Amount to unstake" />
              <Btn kind="grey" size="sm" disabled={!!app.busy || !(Number(unstakeAmt) > 0)} onClick={requestUnstake}>Unstake</Btn>
            </>
          )}
        </div>
        {wallet === 0n && staked === 0n && <p className="fine">You have no KILL on Solana yet. On devnet, ask the Killswitch team to send you some (it comes from Base through LayerZero).</p>}
      </Card>

      <Card
        title="Guardian bond"
        text={`A guardian locks a bond of ${K(bondAmount)} to be listed as active. If it approves something it shouldn't, part of the bond can be taken (slashing), after a case it can answer. Leaving: ask, wait ${dur(s.withdrawDelay)}, withdraw; not while a case is open.`}
      >
        <div className="group kvs">
          <Row k="Status">
            <St s={s.active ? "ok" : s.exitReadyAt ? "hold" : "off"}>
              {s.active ? "Active guardian" : s.exitReadyAt ? "Leaving" : bond > 0n ? "Bonded, not active" : "Not a guardian"}
            </St>
          </Row>
          <Row k="Allowed to bond">{s.openToAll ? "anyone can" : s.approved ? "yes (approved)" : "no: only approved guardians"}</Row>
          <Row k="Your bond">{K(bond)} of {K(bondAmount)}</Row>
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
          {!s.exitReadyAt && bond < bondAmount && (
            <Btn kind="ink" size="sm" disabled={!!app.busy || !(s.openToAll || s.approved) || bondAmount - bond > wallet} onClick={doBond}>
              Bond {K(bondAmount - bond)}
            </Btn>
          )}
          {bond > 0n && !s.exitReadyAt && <Btn kind="grey" size="sm" disabled={!!app.busy} onClick={exit}>Leave as guardian</Btn>}
        </div>
        {!s.openToAll && !s.approved && <p className="fine">On devnet, ask the Killswitch team to approve your wallet address ({shortSol(me.toBase58())}) to try bonding.</p>}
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
