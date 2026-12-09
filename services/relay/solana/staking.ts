// $KILL staking and guardian bonds on Solana, read for the app (the browser has no Solana connection of its own): a
// person's KILL, their stake and rewards so far, the pool, and their guardian bond and any cases. The app builds the
// transactions itself; Phantom signs them and /v1/sol/tx sends them.
import type { Hono } from "hono";
import anchor from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { KS_KILL_IDL } from "../../../shared/solana.js";
import { ClientError } from "../guardian.js";
import * as sol from "./chain.js";

const { AnchorProvider, Program, Wallet } = anchor;
const SCALE = 10n ** 18n;
const st = sol.solDep.staking;
export const stakingProgram = st ? new Program({ ...(KS_KILL_IDL as any), address: st.programId }, new AnchorProvider(sol.conn, new Wallet(sol.relayer), { commitment: "confirmed" })) : null;
const big = (v: { toString(): string }) => BigInt(v.toString());

export function mountStaking(app: Hono, send: (c: any, v: unknown) => Response) {
  if (!st || !stakingProgram) return;
  const pid = stakingProgram.programId;
  const acc = stakingProgram.account as any;
  const mint = new PublicKey(st.mint);
  const pool = new PublicKey(st.pool);
  const registry = new PublicKey(st.registry);
  const pda = (...s: Buffer[]) => PublicKey.findProgramAddressSync(s, pid)[0];

  app.get("/v1/sol/staking", async (c) => {
    let owner: PublicKey;
    try {
      owner = new PublicKey(c.req.query("owner") ?? "");
    } catch {
      throw new ClientError("owner is not a Solana address");
    }
    const now = Math.floor(Date.now() / 1000);
    const ata = getAssociatedTokenAddressSync(mint, owner);
    const [walletBal, p, s, r, g, cases] = await Promise.all([
      sol.conn.getTokenAccountBalance(ata).then((x) => BigInt(x.value.amount), () => 0n),
      acc.stakePool.fetch(pool),
      acc.stakeAccount.fetchNullable(pda(Buffer.from("stake"), pool.toBuffer(), owner.toBuffer())),
      acc.registry.fetch(registry),
      acc.guardianAccount.fetchNullable(pda(Buffer.from("guardian"), registry.toBuffer(), owner.toBuffer())),
      // a case's guardian sits after the discriminator (8), the registry (32) and the id (8)
      acc.case.all([{ memcmp: { offset: 48, bytes: owner.toBase58() } }]),
    ]);
    // rewards so far, brought up to now the way the program settles them
    let rpt = big(p.rewardPerToken);
    const applies = Math.min(now, p.periodFinish.toNumber());
    const total = big(p.totalStaked);
    if (applies > p.lastUpdate.toNumber() && total > 0n) rpt += (BigInt(applies - p.lastUpdate.toNumber()) * big(p.rewardRate) * SCALE) / total;
    const staked = s ? big(s.staked) : 0n;
    const earned = s ? big(s.earned) + (staked * (rpt - big(s.paidPerToken))) / SCALE : 0n;
    const bond = g ? big(g.bond) : 0n;
    const approved = !!g?.approved;
    const exitReadyAt = g ? g.exitReadyAt.toNumber() : 0;
    return send(c, {
      programId: pid.toBase58(), mint: mint.toBase58(), decimals: st.decimals, pool: pool.toBase58(), registry: registry.toBase58(),
      poolVault: p.vault.toBase58(), bondVault: r.vault.toBase58(), now,
      wallet: walletBal.toString(),
      staked: staked.toString(), earned: earned.toString(), pending: s ? big(s.pending).toString() : "0", readyAt: s ? s.readyAt.toNumber() : 0,
      totalStaked: total.toString(), rewardRate: big(p.rewardRate).toString(), periodFinish: p.periodFinish.toNumber(), unstakeDelay: p.unstakeDelay.toNumber(),
      bond: bond.toString(), bondAmount: big(r.bondAmount).toString(), approved, exitReadyAt, openCases: g ? g.openCases : 0,
      active: bond >= big(r.bondAmount) && (r.openToAll || approved) && exitReadyAt === 0,
      openToAll: r.openToAll, withdrawDelay: r.withdrawDelay.toNumber(),
      cases: cases
        .map((x: any) => ({ id: Number(x.account.id), bps: x.account.bps, executableAt: x.account.executableAt.toNumber(), status: x.account.status, evidence: x.account.evidence }))
        .sort((a: any, b: any) => a.id - b.id),
    });
  });
}
