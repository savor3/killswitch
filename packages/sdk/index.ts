// @killswitch/agent — what an AI agent uses to act on a Killswitch wallet.
// The agent only holds a scoped session key. Every operation goes through the relay + guardian,
// and the wallet contract enforces the owner's limits no matter what.
import {
  createPublicClient,
  encodeFunctionData,
  formatUnits,
  http,
  parseUnits,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MockDEXAbi, MockERC20Abi } from "../../shared/abi.js";
import {
  authorizeTransferCall,
  opTypedData,
  toWire,
  readX402Ask,
  readX402Receipt,
  x402NetworkIds,
  x402PaymentHeaders,
  type Call,
  type TokenInfo,
} from "../../shared/protocol.js";

export type AgentOptions = {
  relayUrl: string;
  account: Address;
  agentId: Hex;
  sessionKey: Hex;
};

export type OpResult = {
  id: string;
  status: "confirmed" | "blocked" | "held" | "rejected" | "failed" | "denied";
  verdict: string;
  reasons: string[];
  txHash?: string;
  paused?: boolean;
  remaining?: Record<string, string>;
};

export type X402Options = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** The most this one request may cost, in whole units of the token the site asks for, e.g. "0.10". */
  maxAmount?: string;
  /** Why the agent is buying this, in plain words: the guardian compares it with what is paid. */
  reason?: string;
  /** If the payment is held for the owner, wait this long for their decision before giving up. */
  waitForApprovalMs?: number;
  /** How to fetch the site (default: the global fetch). A hosted server passes one that refuses internal addresses. */
  fetch?: typeof fetch;
};

export type X402Result = {
  paid: boolean;
  status: number;
  body: string;
  price?: string;
  payTo?: Address;
  op?: OpResult;
  settlement?: { success: boolean; transaction?: string; network?: string; payer?: string };
  /** which x402 version the site was paid in */
  x402Version?: 1 | 2;
  note?: string;
};

type Config = {
  chainId: number;
  rpc: string;
  dex: Address;
  tokens: Record<string, TokenInfo>;
};

export function createKillswitchAgent(opts: AgentOptions) {
  const signer = privateKeyToAccount(opts.sessionKey);
  const base = opts.relayUrl.replace(/\/$/, "");
  let cfg: Config | null = null;

  async function api<T>(path: string, init?: RequestInit): Promise<T> {
    const r = await fetch(base + path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
    const body = await r.json();
    if (!r.ok) throw new Error(`Killswitch: ${body.error ?? r.statusText}`);
    return body as T;
  }

  async function config(): Promise<Config> {
    cfg ??= await api<Config>("/v1/config");
    return cfg;
  }

  function token(c: Config, symbol: string): TokenInfo {
    const t = c.tokens[symbol.toUpperCase()];
    if (!t) throw new Error(`unknown token ${symbol}; known: ${Object.keys(c.tokens).join(", ")}`);
    return t;
  }

  /** This agent's own permission: status, allowed calls, caps and what's left. */
  async function status() {
    return api<any>(`/v1/accounts/${opts.account}/agents/${opts.agentId}`);
  }

  async function balances(): Promise<Record<string, string>> {
    const a = await api<any>(`/v1/accounts/${opts.account}`);
    const c = await config();
    const out: Record<string, string> = {};
    for (const [sym, raw] of Object.entries(a.balances as Record<string, string>)) {
      const dec = sym === "ETH" ? 18 : (c.tokens[sym] ?? Object.values(c.tokens).find((t) => t.symbol === sym))?.decimals ?? 18;
      out[sym] = (Number(raw) / 10 ** dec).toString();
    }
    return out;
  }

  /** Money the wallet can draw on beyond its own balance: the owner's Base Account, per token, and what is left of
   *  its spend permission this period. Pulled automatically when a payment needs it. Empty if none is set up. */
  async function funding(): Promise<{ token: string; available: string; baseAccount: string; kind: string }[]> {
    const r = await api<{ funding: any[] }>(`/v1/accounts/${opts.account}/funding`).catch(() => ({ funding: [] }));
    return r.funding
      .filter((f) => f.active)
      .map((f) => ({ token: f.token, available: String(f.available), baseAccount: f.source ?? f.baseAccount, kind: f.kind ?? "coinbase" }));
  }

  /** Sign and submit raw calls. `intent` is what the agent says it is doing; the guardian compares it with the real effect. */
  async function send(calls: Call[], intent: string, ttlSec = 1800, x402?: { url: string }): Promise<OpResult> {
    const c = await config();
    const st = await status();
    if (!st.exists) throw new Error("Killswitch: this agent has no permission on the wallet");
    const deadline = BigInt(Math.floor(Date.now() / 1000) + ttlSec);
    const signature = await signer.signTypedData(
      opTypedData({ chainId: c.chainId, account: opts.account, agentId: opts.agentId, calls, nonce: BigInt(st.nonce), deadline }),
    );
    return api<OpResult>("/v1/ops", {
      method: "POST",
      body: JSON.stringify({ account: opts.account, agentId: opts.agentId, calls: toWire(calls), deadline: deadline.toString(), signature, intent, x402 }),
    });
  }

  /** Send tokens. amount is human units, e.g. "12.5". */
  async function transfer(symbol: string, to: Address, amount: string, intent: string) {
    const c = await config();
    const t = token(c, symbol);
    const data = encodeFunctionData({ abi: MockERC20Abi, functionName: "transfer", args: [to, parseUnits(amount, t.decimals)] });
    return send([{ target: t.address, value: 0n, data }], intent);
  }

  /** Swap on the DEX: approve exactly amountIn, swap, with slippage protection. Leaves no open approval. */
  async function swap(fromSymbol: string, toSymbol: string, amount: string, intent: string, slippageBps = 100) {
    const c = await config();
    const tIn = token(c, fromSymbol);
    token(c, toSymbol);
    const amountIn = parseUnits(amount, tIn.decimals);
    const pub = createPublicClient({ transport: http(c.rpc) });
    const quote = await pub.readContract({ address: c.dex, abi: MockDEXAbi, functionName: "quote", args: [tIn.address, amountIn] });
    const minOut = (quote * BigInt(10_000 - slippageBps)) / 10_000n;
    return send(
      [
        { target: tIn.address, value: 0n, data: encodeFunctionData({ abi: MockERC20Abi, functionName: "approve", args: [c.dex, amountIn] }) },
        { target: c.dex, value: 0n, data: encodeFunctionData({ abi: MockDEXAbi, functionName: "swapExactIn", args: [tIn.address, amountIn, minOut] }) },
      ],
      intent,
    );
  }

  /** Poll an op until it leaves the "held" state (owner approves/denies in the dashboard). */
  async function waitForDecision(id: string, timeoutMs = 120_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const op = await api<any>(`/v1/ops/${id}`);
      if (op.status !== "held" && op.status !== "pending") return op;
      await new Promise((r) => setTimeout(r, 1500));
    }
    return api<any>(`/v1/ops/${id}`);
  }

  /**
   * Fetch a URL that may cost money (x402). If the site answers 402, the price it asks is approved through
   * Killswitch like any payment (caps, allowlist, guardian, owner approval when held) and the request is sent
   * again with the payment. The site, not the agent, says where the money goes; Killswitch decides whether it may.
   */
  async function payX402(url: string, o: X402Options = {}): Promise<X402Result> {
    const c = await config();
    const init: RequestInit = { method: o.method ?? "GET", headers: o.headers, body: o.body };
    const get = o.fetch ?? fetch;
    const first = await get(url, init);
    if (first.status !== 402) {
      // free (2xx/3xx), or an error that isn't a price (404, 429, 5xx): say which, so nobody mistakes an error for free
      const note = first.ok ? "no payment was asked" : `the site answered HTTP ${first.status} without asking for payment; nothing was paid`;
      return { paid: false, status: first.status, body: await first.text(), note };
    }

    // v1 (JSON body) or v2 (PAYMENT-REQUIRED header): the same offers either way
    const ask = await readX402Ask(first);
    const networks = x402NetworkIds(c.chainId);
    const tokens = Object.values(c.tokens);
    // the "exact" scheme, on this wallet's network, in a token this wallet knows, paid by EIP-3009 (the wallet can't
    // sign Permit2, which a v2 offer may ask for instead)
    const req = (ask?.offers ?? []).find(
      (r) =>
        r.scheme === "exact" &&
        networks.includes(r.network) &&
        tokens.some((t) => t.address.toLowerCase() === r.asset?.toLowerCase()) &&
        (r.extra?.assetTransferMethod ?? "eip3009") === "eip3009",
    );
    if (!ask || !req) {
      const offered = (ask?.offers ?? []).map((r) => `${r.scheme} on ${r.network}${r.extra?.assetTransferMethod === "permit2" ? " (Permit2)" : ""}`).join(", ") || "nothing readable";
      return { paid: false, status: 402, body: "", note: `this site asks for a payment this wallet can't make (it offers: ${offered}; this wallet pays on ${networks.join(" / ")})` };
    }
    const t = tokens.find((x) => x.address.toLowerCase() === req.asset.toLowerCase())!;
    const value = BigInt(req.amount);
    const price = `${formatUnits(value, t.decimals)} ${t.symbol}`;
    if (o.maxAmount !== undefined && value > parseUnits(o.maxAmount, t.decimals)) {
      return { paid: false, status: 402, body: "", price, note: `the site asks ${price}, more than the ${o.maxAmount} ${t.symbol} you allowed for this request` };
    }

    const now = Math.floor(Date.now() / 1000);
    // the wallet keeps an approval collectable for at most an hour; long enough for the owner to approve a held one
    const ttl = Math.min(Math.max(req.maxTimeoutSeconds ?? 300, 120), 3000);
    const authorization = {
      from: opts.account,
      to: req.payTo,
      value: value.toString(),
      validAfter: "0",
      validBefore: String(now + ttl),
      nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) as Hex,
    };
    const intent = `x402: pay ${price} for ${req.resource || url}${req.description ? ` (${req.description})` : ""}${o.reason ? `. ${o.reason}` : ""}`;
    let op = await send([authorizeTransferCall(opts.account, t.address, authorization)], intent, ttl, { url: req.resource || url });
    if (op.status === "held" && o.waitForApprovalMs) {
      const after = await waitForDecision(op.id, o.waitForApprovalMs);
      op = { ...op, status: after.status, txHash: after.tx_hash ?? undefined, reasons: after.reasons ?? op.reasons };
    }
    if (op.status !== "confirmed") return { paid: false, status: 402, body: "", price, op, note: `Killswitch did not approve the payment (${op.status})` };

    // the wallet's "signature" is its own approval, checked on-chain through ERC-1271; the bytes only name the agent.
    // Sent in the version the site asked in.
    const payment = x402PaymentHeaders(ask, req, { authorization, signature: opts.agentId });
    const paidRes = await get(url, { ...init, headers: { ...(o.headers ?? {}), ...payment } });
    return {
      paid: paidRes.ok,
      status: paidRes.status,
      body: await paidRes.text(),
      price,
      payTo: req.payTo,
      op,
      settlement: readX402Receipt(paidRes),
      x402Version: req.version,
      note: paidRes.ok ? undefined : "the site refused the payment after Killswitch approved it; the approval expires unused",
    };
  }

  return { address: signer.address, config, status, balances, funding, send, transfer, swap, payX402, waitForDecision };
}

export type KillswitchAgent = ReturnType<typeof createKillswitchAgent>;
