// Funding from the owner's Base Account (Coinbase spend permissions). The owner names their Base Account on the
// wallet (setFundingSource) and the Base Account grants the wallet a spend permission; the relay keeps that permission
// and, right before an agent's payment runs, has the guardian pull exactly what the wallet is short. The money stays
// in the Base Account until a payment needs it; the caps count what leaves the Killswitch wallet, as always.
import { formatUnits, isAddress, type Address, type Hex } from "viem";
import { fmt, tokenByAddress } from "../../shared/protocol.js";
import { permissionFromWire, permissionToWire, type SpendPermission, type SpendPermissionWire } from "../../shared/spendPermission.js";
import * as chain from "./chain.js";
import * as store from "./db.js";
import { ClientError } from "./guardian.js";

const { dep } = chain;
const key = (account: Address, token: Address) => `funding:${account.toLowerCase()}:${token.toLowerCase()}`;

export type Pull = { permission: SpendPermission; value: bigint; token: Address };

export function storedPermission(account: Address, token: Address): SpendPermission | null {
  const v = store.kvGet(key(account, token));
  return v ? permissionFromWire(JSON.parse(v) as SpendPermissionWire) : null;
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
 * the owner's Base Account, if the owner named one and its permission is on file. No pull when the wallet has enough,
 * and none the Base Account can't cover (the op is then checked as it is, and fails on the wallet's own balance).
 */
export async function plan(account: Address, decoded: Parameters<typeof needs>[0]): Promise<Pull[]> {
  const pulls: Pull[] = [];
  for (const [token, need] of needs(decoded)) {
    const permission = storedPermission(account, token as Address);
    if (!permission) continue;
    const have = await chain.tokenBalance(account, token as Address);
    if (have >= need) continue;
    const source = await chain.fundingSource(account, token as Address);
    if (!source || source.toLowerCase() !== permission.account.toLowerCase()) continue;
    pulls.push({ permission, value: need - have, token: token as Address });
  }
  return pulls;
}

/** Record a Base Account's spend permission to this wallet (approving it on-chain first if it came signed). */
export async function register(account: Address, wire: SpendPermissionWire, signature?: Hex) {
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
  store.kvSet(key(account, p.token), JSON.stringify(permissionToWire(p)));
  return { ...(await info(account)), approvedTx };
}

/** The funding sources on file for a wallet: per token, the Base Account, its balance, and what is left to pull. */
export async function info(account: Address) {
  const out = [];
  for (const t of Object.values(dep.tokens)) {
    const p = storedPermission(account, t.address);
    if (!p) continue;
    const source = await chain.fundingSource(account, t.address);
    const active = !!source && source.toLowerCase() === p.account.toLowerCase();
    const [left, balance] = await Promise.all([chain.permissionLeft(p), chain.tokenBalance(p.account, t.address)]);
    out.push({
      token: t.symbol, address: t.address, baseAccount: p.account, active,
      balance: fmt(dep, t.address, balance), leftThisPeriod: fmt(dep, t.address, left),
      // what a payment can draw on right now, as a plain number: the smaller of the balance and what is left
      available: active ? formatUnits(balance < left ? balance : left, t.decimals) : "0",
      allowance: fmt(dep, t.address, p.allowance), periodSeconds: p.period, ends: p.end,
    });
  }
  return { funding: out };
}
