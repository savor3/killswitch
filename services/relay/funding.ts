// Funding from the owner's own wallet: a Coinbase Base Account (spend permission) or a MetaMask account (Advanced
// Permission, i.e. a delegation). The owner names that account on the wallet (setFundingSource) and the account grants
// the wallet a daily limit; the relay keeps the grant and, right before an agent's payment runs, has the guardian pull
// exactly what the wallet is short. The money stays in the owner's wallet until a payment needs it; the caps count what
// leaves the Killswitch wallet, as always.
import { decodeAbiParameters, formatUnits, isAddress, isHex, type Address, type Hex } from "viem";
import { fmt, tokenByAddress } from "../../shared/protocol.js";
import {
  DELEGATION_MANAGER, DelegationManagerAbi, DelegationTuple, ERC20_PERIOD_TRANSFER_ENFORCER, Erc20PeriodEnforcerAbi,
  permissionFromWire, permissionToWire, type SpendPermission, type SpendPermissionWire,
} from "../../shared/spendPermission.js";
import * as chain from "./chain.js";
import * as store from "./db.js";
import { ClientError } from "./guardian.js";

const { dep } = chain;
const key = (account: Address, token: Address) => `funding:${account.toLowerCase()}:${token.toLowerCase()}`;

type MetaMaskGrant = { kind: "metamask"; context: Hex; token: Address; delegator: Address };
type Stored = { kind: "coinbase"; permission: SpendPermission } | MetaMaskGrant;

export type Pull =
  | { kind: "coinbase"; token: Address; value: bigint; source: Address; permission: SpendPermission }
  | { kind: "metamask"; token: Address; value: bigint; source: Address; context: Hex };

function stored(account: Address, token: Address): Stored | null {
  const v = store.kvGet(key(account, token));
  if (!v) return null;
  const o = JSON.parse(v);
  if (o.kind === "metamask") return o as MetaMaskGrant;
  return { kind: "coinbase", permission: permissionFromWire((o.permission ?? o) as SpendPermissionWire) };
}

/** The delegation chain in a MetaMask permission context (leaf first, root last). */
function delegations(context: Hex) {
  return decodeAbiParameters([{ type: "tuple[]", components: DelegationTuple.components }], context)[0];
}

/** What an op will take out of the wallet, per token: payments, x402 approvals and what a swap sells. */
export function needs(decoded: { kind: string; token?: Address; amount?: bigint; tokenIn?: Address; amountIn?: bigint }[]) {
  const need = new Map<string, bigint>();
  const add = (t: Address, v: bigint) => need.set(t.toLowerCase(), (need.get(t.toLowerCase()) ?? 0n) + v);
  for (const d of decoded) {
    if ((d.kind === "transfer" || d.kind === "x402") && d.token && d.amount) add(d.token, d.amount);
    if (d.kind === "swap" && d.tokenIn && d.amountIn) add(d.tokenIn, d.amountIn);
  }
  return need;
}

/**
 * The pulls an op needs before it can run: for each token it moves, the shortfall below what the wallet holds, from
 * the owner's account, if the owner named one and its grant is on file. No pull when the wallet has enough.
 */
export async function plan(account: Address, decoded: Parameters<typeof needs>[0]): Promise<Pull[]> {
  const pulls: Pull[] = [];
  for (const [t, need] of needs(decoded)) {
    const token = t as Address;
    const s = stored(account, token);
    if (!s) continue;
    const have = await chain.tokenBalance(account, token);
    if (have >= need) continue;
    const source = await chain.fundingSource(account, token);
    if (!source) continue;
    if (s.kind === "coinbase" && source.toLowerCase() === s.permission.account.toLowerCase()) {
      pulls.push({ kind: "coinbase", token, value: need - have, source, permission: s.permission });
    }
    if (s.kind === "metamask" && source.toLowerCase() === s.delegator.toLowerCase()) {
      pulls.push({ kind: "metamask", token, value: need - have, source, context: s.context });
    }
  }
  return pulls;
}

/** Record a grant from the owner's account: a Coinbase spend permission (approving a signed one on-chain first) or a
 *  MetaMask Advanced Permission's context. */
export async function register(account: Address, body: any) {
  if (body?.kind === "metamask") return registerMetaMask(account, body);
  return registerCoinbase(account, body.permission, body.signature);
}

async function registerCoinbase(account: Address, wire: SpendPermissionWire, signature?: Hex) {
  let p: SpendPermission;
  try {
    p = permissionFromWire(wire);
  } catch {
    throw new ClientError("not a spend permission");
  }
  if (!isAddress(p.account) || !isAddress(p.token)) throw new ClientError("not a spend permission");
  if (p.spender.toLowerCase() !== account.toLowerCase()) throw new ClientError("the spend permission must name this wallet as its spender");
  if (!tokenByAddress(dep, p.token)) throw new ClientError("the spend permission is for a token this network's Killswitch doesn't know");
  const source = await chain.fundingSource(account, p.token);
  if (source === null) throw new ClientError("the wallet owner hasn't named a funding source for this token (or this wallet predates funding)");
  if (source.toLowerCase() !== p.account.toLowerCase()) throw new ClientError("the spend permission comes from a different account than the one the owner named");
  let approvedTx: string | undefined;
  if ((await chain.permissionLeft(p)) === 0n && Math.floor(Date.now() / 1000) < p.end) {
    if (!signature) throw new ClientError("the spend permission isn't approved yet: send its signature, or approve it in the Base Account");
    approvedTx = await chain.approvePermission(p, signature);
  }
  store.kvSet(key(account, p.token), JSON.stringify({ kind: "coinbase", permission: permissionToWire(p) }));
  return { ...(await info(account)), approvedTx };
}

async function registerMetaMask(account: Address, body: { context?: string; delegationManager?: string }) {
  const context = body.context as Hex;
  if (!context || !isHex(context)) throw new ClientError("context is required (the permission context MetaMask returned)");
  if (body.delegationManager && body.delegationManager.toLowerCase() !== DELEGATION_MANAGER.toLowerCase()) {
    throw new ClientError(`this permission is for another DelegationManager (${body.delegationManager}); Killswitch uses ${DELEGATION_MANAGER}`);
  }
  let chainOfDelegations;
  try {
    chainOfDelegations = delegations(context);
  } catch {
    throw new ClientError("not a MetaMask permission context");
  }
  if (!chainOfDelegations.length) throw new ClientError("the permission context is empty");
  if (chainOfDelegations[0].delegate.toLowerCase() !== account.toLowerCase()) throw new ClientError("the MetaMask permission must be given to this wallet");
  const root = chainOfDelegations[chainOfDelegations.length - 1];
  const period = chainOfDelegations.flatMap((d) => d.caveats).find((c) => c.enforcer.toLowerCase() === ERC20_PERIOD_TRANSFER_ENFORCER.toLowerCase());
  if (!period) throw new ClientError("expected an ERC-20 periodic permission (a token and an amount per period)");
  const token = (`0x${period.terms.slice(2, 42)}`) as Address;
  if (!tokenByAddress(dep, token)) throw new ClientError("the permission is for a token this network's Killswitch doesn't know");
  const source = await chain.fundingSource(account, token);
  if (source === null) throw new ClientError("the wallet owner hasn't named a funding source for this token (or this wallet predates funding)");
  if (source.toLowerCase() !== root.delegator.toLowerCase()) throw new ClientError("the permission comes from a different account than the one the owner named");
  store.kvSet(key(account, token), JSON.stringify({ kind: "metamask", context, token, delegator: root.delegator } satisfies MetaMaskGrant));
  return info(account);
}

/** What a MetaMask permission still allows this period (from MetaMask's own enforcer), and its per-period amount. */
async function metaMaskLeft(g: MetaMaskGrant): Promise<{ left: bigint; allowance: bigint; period: number; disabled: boolean }> {
  const ds = delegations(g.context);
  for (const d of ds) {
    const c = d.caveats.find((x) => x.enforcer.toLowerCase() === ERC20_PERIOD_TRANSFER_ENFORCER.toLowerCase());
    if (!c) continue;
    const hash = await chain.pub.readContract({ address: DELEGATION_MANAGER, abi: DelegationManagerAbi, functionName: "getDelegationHash", args: [d as any] });
    const disabled = await chain.pub.readContract({ address: DELEGATION_MANAGER, abi: DelegationManagerAbi, functionName: "disabledDelegations", args: [hash] }).catch(() => false);
    const [[available], [, periodAmount, periodDuration]] = await Promise.all([
      chain.pub.readContract({ address: c.enforcer, abi: Erc20PeriodEnforcerAbi, functionName: "getAvailableAmount", args: [hash, DELEGATION_MANAGER, c.terms] }),
      chain.pub.readContract({ address: c.enforcer, abi: Erc20PeriodEnforcerAbi, functionName: "getTermsInfo", args: [c.terms] }),
    ]);
    return { left: disabled ? 0n : available, allowance: periodAmount, period: Number(periodDuration), disabled };
  }
  return { left: 0n, allowance: 0n, period: 0, disabled: false };
}

/** The funding sources on file for a wallet: per token, the owner's account, its balance, and what is left to pull. */
export async function info(account: Address) {
  const out = [];
  for (const t of Object.values(dep.tokens)) {
    const s = stored(account, t.address);
    if (!s) continue;
    const from = s.kind === "coinbase" ? s.permission.account : s.delegator;
    const source = await chain.fundingSource(account, t.address);
    const active = !!source && source.toLowerCase() === from.toLowerCase();
    const balance = await chain.tokenBalance(from, t.address);
    let left: bigint, allowance: bigint, periodSeconds: number, ends: number | null;
    if (s.kind === "coinbase") {
      left = await chain.permissionLeft(s.permission);
      allowance = s.permission.allowance;
      periodSeconds = s.permission.period;
      ends = s.permission.end;
    } else {
      const m = await metaMaskLeft(s).catch(() => ({ left: 0n, allowance: 0n, period: 0, disabled: false }));
      left = m.left;
      allowance = m.allowance;
      periodSeconds = m.period;
      ends = null;
    }
    out.push({
      kind: s.kind, token: t.symbol, address: t.address,
      // `baseAccount` kept for older clients: the account the money comes from
      source: from, baseAccount: from, active,
      balance: fmt(dep, t.address, balance), leftThisPeriod: fmt(dep, t.address, left),
      available: active ? formatUnits(balance < left ? balance : left, t.decimals) : "0",
      allowance: fmt(dep, t.address, allowance), periodSeconds, ends,
    });
  }
  return { funding: out };
}
