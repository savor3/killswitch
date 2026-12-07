// Shared protocol helpers used by the relay, SDK, MCP server, dashboard and demo.
import {
  decodeErrorResult,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  formatUnits,
  keccak256,
  type Address,
  type Hex,
} from "viem";
import { KillswitchAccountAbi } from "./abi.js";
import { DelegationManagerAbi, SpendPermissionManagerAbi } from "./spendPermission.js";

export type Call = { target: Address; value: bigint; data: Hex };
export type WireCall = { target: Address; value: string; data: Hex };

export type TokenInfo = { symbol: string; address: Address; decimals: number };

export type Deployment = {
  chainId: number;
  rpc: string;
  factory: Address;
  dex: Address;
  tokens: Record<string, TokenInfo>;
  /** ETH is represented as address(0) in spend limits */
  deployedAt: number;
  /** Earlier factories on this chain: their wallets still work (with the features of their own contract version). */
  previousFactories?: { address: Address; deployedAt: number }[];
};

export const ETH: TokenInfo = {
  symbol: "ETH",
  address: "0x0000000000000000000000000000000000000000",
  decimals: 18,
};

export const SELECTORS = {
  transfer: "0xa9059cbb",
  approve: "0x095ea7b3",
  transferFrom: "0x23b872dd",
} as const;

const callTuple = [
  {
    type: "tuple[]",
    components: [
      { name: "target", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
  },
] as const;

export function callsHash(calls: Call[]): Hex {
  return keccak256(encodeAbiParameters(callTuple, [calls]));
}

export function opTypedData(p: {
  chainId: number;
  account: Address;
  agentId: Hex;
  calls: Call[];
  nonce: bigint;
  deadline: bigint;
}) {
  return {
    domain: { name: "Killswitch", version: "1", chainId: p.chainId, verifyingContract: p.account },
    types: {
      AgentOp: [
        { name: "agentId", type: "bytes32" },
        { name: "callsHash", type: "bytes32" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "AgentOp" as const,
    message: { agentId: p.agentId, callsHash: callsHash(p.calls), nonce: p.nonce, deadline: p.deadline },
  };
}

export const toWire = (calls: Call[]): WireCall[] =>
  calls.map((c) => ({ target: c.target, value: c.value.toString(), data: c.data }));
export const fromWire = (calls: WireCall[]): Call[] =>
  calls.map((c) => ({ target: c.target, value: BigInt(c.value), data: c.data }));

/** JSON.stringify that survives bigint */
export const json = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

export function tokenByAddress(dep: Deployment, addr: string): TokenInfo | undefined {
  if (addr.toLowerCase() === ETH.address) return ETH;
  return Object.values(dep.tokens).find((t) => t.address.toLowerCase() === addr.toLowerCase());
}

export function fmt(dep: Deployment, token: string, amount: bigint): string {
  const t = tokenByAddress(dep, token);
  if (!t) return amount.toString();
  const n = Number(formatUnits(amount, t.decimals));
  return `${n.toLocaleString("en-US", { maximumFractionDigits: t.decimals > 6 ? 6 : 2 })} ${t.symbol}`;
}

/** Turn contract revert data into a short human sentence. */
export function explainRevert(dep: Deployment, data: Hex | undefined): { name: string; human: string; args?: readonly unknown[] } {
  if (!data || data === "0x") return { name: "Unknown", human: "transaction reverted" };
  try {
    // the wallet's own errors, or Coinbase's spend permission manager's when funding from a Base Account fails
    const err = decodeErrorResult({
      abi: [...KillswitchAccountAbi, ...SpendPermissionManagerAbi.filter((x) => x.type === "error"), ...DelegationManagerAbi.filter((x) => x.type === "error")],
      data,
    });
    const a = (err.args ?? []) as readonly any[];
    const f = (t: string, v: bigint) => fmt(dep, t, v);
    const human: Record<string, () => string> = {
      CapExceeded: () => `over spending cap: ${f(a[0], a[1])} would be used of ${f(a[0], a[2])} allowed this period`,
      CosignRequired: () => `needs guardian co-signature: moves ${f(a[0], a[1])}, threshold ${f(a[0], a[2])}`,
      CallNotAllowed: () => `call not on the allowlist (contract ${short(a[0])}, function ${a[1]})`,
      AgentIsPaused: () => "agent is paused",
      AgentKilled: () => "all agents were killed by the owner",
      PermissionExpired: () => "permission has expired",
      UnknownAgent: () => "agent has no permission on this account (revoked or never granted)",
      DeadlinePassed: () => "operation deadline passed",
      BadAgentSignature: () => "bad agent signature or stale nonce",
      BadGuardianSignature: () => "bad guardian signature",
      DanglingAllowance: () => `leaves an open token approval to ${short(a[1])}; approve only what you spend`,
      SelfCallForbidden: () => "agents may not call the wallet itself",
      NativeValueNotAllowed: () => "agent may not send ETH",
      CallFailed: () => `call #${a[0]} failed inside the target contract`,
      Reentrancy: () => "re-entrancy blocked",
      AuthorizationWindow: () => "x402 payment window must end within the next hour",
      AgentOnly: () => "x402 payments can only be approved inside an agent operation",
      FundingNotAllowed: () => "this wallet may not be funded from that account (the owner hasn't named it as the funding source)",
      FundingShort: () => `funding from the Base Account brought ${a[0]} instead of ${a[1]}`,
      ExceededSpendPermission: () => "not enough left in the Coinbase spend permission this period: the Base Account's own limit is used up",
      UnauthorizedSpendPermission: () => "the Coinbase spend permission is not approved, or was revoked in the Base Account",
      BeforeSpendPermissionStart: () => "the Coinbase spend permission hasn't started yet",
      AfterSpendPermissionEnd: () => "the Coinbase spend permission has ended",
      CannotUseADisabledDelegation: () => "the MetaMask permission was turned off in MetaMask",
      InvalidDelegate: () => "the MetaMask permission was not given to this wallet",
      InvalidERC1271Signature: () => "the MetaMask permission's signature is not valid (was the account changed?)",
      InvalidEOASignature: () => "the MetaMask permission's signature is not valid",
      Error: () =>
        /transfer-amount-exceeded/.test(String(a[0]))
          ? "not enough left in the MetaMask permission this period: its own limit is used up"
          : /expired|not-started|before-start/i.test(String(a[0]))
            ? "the MetaMask permission isn't active (expired or not started)"
            : `reverted: ${a[0]}`,
    };
    return { name: err.errorName, args: a, human: human[err.errorName]?.() ?? err.errorName };
  } catch {
    return { name: "Unknown", human: `reverted (${data.slice(0, 10)})` };
  }
}

export const short = (a: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");

// ------------------------------------------------------------------ x402
// An x402 seller answers 402 with what it wants (PaymentRequirements); the buyer pays with an EIP-3009
// TransferWithAuthorization. A Killswitch wallet "signs" it by approving that one payment in an agent op
// (KillswitchAccount.authorizeTransfer), so the owner's caps, allowlist and guardian review apply to it.

/** x402's network names for the chains Killswitch runs on. */
export const X402_NETWORKS: Record<number, string> = {
  1: "ethereum",
  8453: "base",
  84532: "base-sepolia",
  11155111: "sepolia",
  31337: "localhost",
};

export type X402Requirement = {
  scheme: string;
  network: string;
  maxAmountRequired: string;
  resource: string;
  description?: string;
  mimeType?: string;
  payTo: Address;
  maxTimeoutSeconds?: number;
  asset: Address;
  extra?: Record<string, unknown>;
};

export type X402Authorization = { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex };

/** What the agent op carries: one call on the wallet itself that approves exactly this payment. */
export function authorizeTransferCall(account: Address, token: Address, a: Omit<X402Authorization, "from">): Call {
  return {
    target: account,
    value: 0n,
    data: encodeFunctionData({
      abi: KillswitchAccountAbi,
      functionName: "authorizeTransfer",
      args: [token, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce],
    }),
  };
}

/** Reads an authorizeTransfer call back, or null if the call is something else. */
export function decodeAuthorizeTransfer(account: Address, c: Call) {
  if (c.target.toLowerCase() !== account.toLowerCase()) return null;
  try {
    const d = decodeFunctionData({ abi: KillswitchAccountAbi, data: c.data });
    if (d.functionName !== "authorizeTransfer") return null;
    const [token, to, value, validAfter, validBefore, nonce] = d.args as [Address, Address, bigint, bigint, bigint, Hex];
    return { token, to, value, validAfter, validBefore, nonce };
  } catch {
    return null;
  }
}

// x402 comes in two wire versions, and sites speak either (or both); the payment itself, an EIP-3009
// TransferWithAuthorization, is the same in both:
//   v1: the 402 body is JSON { x402Version: 1, accepts: [{ maxAmountRequired, resource, network: "base-sepolia", … }] };
//       the buyer answers with an X-PAYMENT header, the seller with X-PAYMENT-RESPONSE.
//   v2: the 402 carries a base64 PAYMENT-REQUIRED header { x402Version: 2, resource: { url, … }, accepts: [{ amount,
//       network: "eip155:84532", … }] }; the buyer answers with PAYMENT-SIGNATURE, repeating the offer it took
//       ("accepted") and the resource; the seller with PAYMENT-RESPONSE.
// (As the reference implementation, @x402/core 2.x, does.)

/** base64 of UTF-8 text (resource descriptions may hold any character; btoa takes Latin-1 only). */
export const b64encode = (s: string) => btoa(Array.from(new TextEncoder().encode(s), (b) => String.fromCharCode(b)).join(""));
export const b64decode = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

/** One way a site will take payment, in either version's terms. */
export type X402Offer = {
  version: 1 | 2;
  scheme: string;
  network: string;
  asset: Address;
  amount: string;
  payTo: Address;
  maxTimeoutSeconds?: number;
  /** the paid URL, as the site names it */
  resource: string;
  description?: string;
  extra?: Record<string, unknown>;
  /** the offer exactly as the site sent it (v2 sends it back as "accepted") */
  raw: Record<string, unknown>;
};
export type X402Ask = { version: 1 | 2; offers: X402Offer[]; resource?: Record<string, unknown>; extensions?: Record<string, unknown>; error?: string };

/** The network names a chain goes by in x402: v1's ("base-sepolia") and v2's CAIP-2 id ("eip155:84532"). */
export const x402NetworkIds = (chainId: number) => [X402_NETWORKS[chainId], `eip155:${chainId}`].filter(Boolean) as string[];

/** What a 402 response asks for, whichever version the site speaks; null if it isn't an x402 answer. */
export async function readX402Ask(res: Response): Promise<X402Ask | null> {
  const header = res.headers.get("payment-required");
  if (header) {
    const pr = JSON.parse(b64decode(header)) as { x402Version?: number; error?: string; resource?: { url?: string; description?: string }; accepts?: any[]; extensions?: Record<string, unknown> };
    return {
      version: 2,
      resource: pr.resource as Record<string, unknown> | undefined,
      extensions: pr.extensions,
      error: pr.error,
      offers: (pr.accepts ?? []).map((r) => ({
        version: 2 as const, scheme: r.scheme, network: r.network, asset: r.asset, amount: String(r.amount), payTo: r.payTo,
        maxTimeoutSeconds: r.maxTimeoutSeconds, resource: pr.resource?.url ?? "", description: pr.resource?.description, extra: r.extra, raw: r,
      })),
    };
  }
  const body = (await res.json().catch(() => null)) as { x402Version?: number; error?: string; accepts?: any[] } | null;
  if (!body || !Array.isArray(body.accepts)) return null;
  return {
    version: 1,
    error: body.error,
    offers: body.accepts.map((r) => ({
      version: 1 as const, scheme: r.scheme, network: r.network, asset: r.asset, amount: String(r.maxAmountRequired), payTo: r.payTo,
      maxTimeoutSeconds: r.maxTimeoutSeconds, resource: r.resource ?? "", description: r.description, extra: r.extra, raw: r,
    })),
  };
}

/** The header that pays for an offer, in the version the site asked in. */
export function x402PaymentHeaders(ask: X402Ask, offer: X402Offer, payload: { authorization: X402Authorization; signature: Hex }): Record<string, string> {
  if (offer.version === 2) {
    const body = { x402Version: 2, payload, extensions: ask.extensions, resource: ask.resource, accepted: offer.raw };
    return { "PAYMENT-SIGNATURE": b64encode(JSON.stringify(body)) };
  }
  return { "X-PAYMENT": b64encode(JSON.stringify({ x402Version: 1, scheme: offer.scheme, network: offer.network, payload })) };
}

/** The seller's settlement receipt, from either version's header. */
export function readX402Receipt(res: Response): { success: boolean; transaction?: string; network?: string; payer?: string } | undefined {
  const h = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
  if (!h) return undefined;
  try {
    return JSON.parse(b64decode(h));
  } catch {
    return undefined;
  }
}

/** The v1 X-PAYMENT header (the test seller's own reading of it is parseX402Header). */
export function x402PaymentHeader(p: { network: string; authorization: X402Authorization; signature: Hex }): string {
  return b64encode(JSON.stringify({ x402Version: 1, scheme: "exact", network: p.network, payload: { signature: p.signature, authorization: p.authorization } }));
}

/** A payment header the seller received, v1 (X-PAYMENT) or v2 (PAYMENT-SIGNATURE): its version, network and payload. */
export function parseX402Header(header: string): { x402Version: number; scheme: string; network: string; payload: { signature: Hex; authorization: X402Authorization }; accepted?: Record<string, unknown> } {
  const p = JSON.parse(b64decode(header));
  return p.x402Version === 2 ? { ...p, scheme: p.accepted?.scheme, network: p.accepted?.network } : p;
}

/** Well-known Anvil dev keys. Local chain only — never use on a real network. */
export const ANVIL_KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  relayer: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  guardian: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  attacker: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  vendor: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
} as const satisfies Record<string, Hex>;
