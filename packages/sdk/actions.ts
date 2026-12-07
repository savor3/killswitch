// The Killswitch wallet actions, once, for every integration (MCP, AgentKit, ElizaOS, Virtuals GAME): what each
// action is called, what the model is told about it, what it takes, and what it does and says back. Framework
// neutral: inputs are plain field descriptions, so each adapter builds its own schema (with its own zod version).
import { isAddress, type Address } from "viem";
import type { KillswitchAgent, OpResult } from "./index.js";

export type Field = { description: string; optional?: boolean };
export type ActionSpec = { name: string; description: string; fields: Record<string, Field> };

export const ACTIONS = {
  status: {
    name: "wallet_status",
    description:
      "Show what this agent is allowed to do with the user's wallet: active/paused, allowed actions, spending caps and how much is left, plus wallet balances. Call this before spending.",
    fields: {},
  },
  send: {
    name: "wallet_send",
    description: "Send tokens from the user's wallet. Subject to the owner's caps and guardian review. Always state the real reason in `reason`.",
    fields: {
      token: { description: "Token symbol, e.g. USDC" },
      to: { description: "Recipient address (0x…)" },
      amount: { description: 'Amount in whole units, e.g. "12.5"' },
      reason: { description: "Why you are sending this, in plain words" },
    },
  },
  swap: {
    name: "wallet_swap",
    description: "Swap one token for another on the approved exchange (e.g. USDC → WETH). Subject to the owner's caps and guardian review.",
    fields: {
      from: { description: "Token to sell, e.g. USDC" },
      to: { description: "Token to buy, e.g. WETH" },
      amount: { description: "Amount of `from` to sell, in whole units" },
      reason: { description: "Why you are making this trade" },
    },
  },
  payX402: {
    name: "wallet_pay_x402",
    description:
      "Fetch a paid web resource or API that charges per request with x402 (it answers HTTP 402 Payment Required). " +
      "The price the site asks is paid from the user's wallet only if the owner's caps and guardian review allow it, " +
      "and the response is returned. Use it when a site or API asks for payment; set maxAmount to the most you would pay.",
    fields: {
      url: { description: "The URL to fetch, e.g. https://api.example.com/report" },
      method: { description: "HTTP method, default GET", optional: true },
      body: { description: "Request body for POST/PUT, as text (e.g. JSON)", optional: true },
      maxAmount: { description: 'The most this one request may cost, in whole token units, e.g. "0.10"', optional: true },
      reason: { description: "Why you are buying this, in plain words" },
    },
  },
} satisfies Record<string, ActionSpec>;

export type ActionKey = keyof typeof ACTIONS;

/** A zod object shape for an action's fields, with whichever zod the framework uses (v3 or v4). */
export function zodShape(z: { string: () => any }, spec: ActionSpec): Record<string, any> {
  return Object.fromEntries(
    Object.entries(spec.fields).map(([k, f]) => {
      const s = z.string().describe(f.description);
      return [k, f.optional ? s.optional() : s];
    }),
  );
}

/** What an operation's result means, for the model: do not retry a block, tell the user about a hold. */
export function explain(r: OpResult) {
  const lines = [`status: ${r.status}`];
  if (r.status === "confirmed") lines.push(`done. tx ${r.txHash}`);
  if (r.status === "held") lines.push("The wallet owner must approve this operation. Do not retry; tell the user it is waiting for approval.");
  if (r.status === "blocked" || r.status === "rejected") lines.push("This operation is NOT allowed. Do not retry or try to work around it; report it to the user.");
  if (r.paused) lines.push("Your permission has been PAUSED by the guardian. Stop using the wallet and tell the user.");
  if (r.reasons?.length) lines.push("reasons:", ...r.reasons.map((x) => `- ${x}`));
  if (r.remaining) lines.push(`remaining allowance this period: ${Object.values(r.remaining).join(", ")}`);
  return lines.join("\n");
}

export type RunOptions = {
  /** How the x402 action fetches a site. A hosted server passes one that refuses internal addresses. */
  fetch?: typeof fetch;
  /** How long a held x402 payment waits for the owner's decision (default 90 s). */
  waitForApprovalMs?: number;
};

const str = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** The actions bound to one agent: each takes the model's arguments and returns the text the model reads. */
export function walletActions(agent: KillswitchAgent, opts: RunOptions = {}) {
  const guard = (fn: () => Promise<string>) => fn().catch((e) => `error: ${(e as Error).message}`);
  return {
    status: () =>
      guard(async () => {
        const [s, b, f] = await Promise.all([agent.status(), agent.balances(), agent.funding()]);
        return str({
          agent: s.label,
          active: s.active,
          paused: s.paused,
          killed: s.killed,
          expires: new Date(s.validUntil * 1000).toISOString(),
          allowed: s.rules.map((r: any) => r.name),
          caps: s.limits.map((l: any) => `${l.text} used this period (guardian co-signs single ops above ${Number(l.cosignAbove) / 10 ** l.decimals} ${l.symbol})`),
          balances: b,
          ...(f.length
            ? {
                alsoAvailable: f.map((x) => `${x.available} ${x.token} more from the owner's ${x.kind === "metamask" ? "MetaMask" : "Base Account"} (pulled automatically when a payment needs it)`),
              }
            : {}),
          networkFees: "Paid by the Killswitch relayer. This wallet needs no ETH for gas; the agent never pays fees.",
        });
      }),

    send: (a: { token: string; to: string; amount: string; reason: string }) =>
      guard(async () => {
        if (!isAddress(a.to)) return "invalid recipient address";
        return explain(await agent.transfer(a.token, a.to as Address, a.amount, a.reason));
      }),

    swap: (a: { from: string; to: string; amount: string; reason: string }) =>
      guard(async () => explain(await agent.swap(a.from, a.to, a.amount, a.reason))),

    payX402: (a: { url: string; method?: string; body?: string; maxAmount?: string; reason: string }) =>
      guard(async () => {
        try {
          new URL(a.url);
        } catch {
          return "invalid url";
        }
        const headers = a.body ? { "content-type": "application/json" } : undefined;
        const r = await agent.payX402(a.url, {
          method: a.method, body: a.body, headers, maxAmount: a.maxAmount, reason: a.reason,
          waitForApprovalMs: opts.waitForApprovalMs ?? 90_000, fetch: opts.fetch,
        });
        const lines = [r.paid ? `paid ${r.price} to ${r.payTo}` : r.note ?? `not paid (HTTP ${r.status})`];
        if (r.op && !r.paid) lines.push(explain(r.op));
        if (r.op?.status === "held") lines.push("The owner has not decided yet. Tell the user the payment is waiting for approval in the Killswitch dashboard.");
        if (r.settlement?.transaction) lines.push(`settled on-chain: ${r.settlement.transaction}`);
        if (r.body) lines.push(`HTTP ${r.status} response:`, r.body.length > 6000 ? `${r.body.slice(0, 6000)}\n… (truncated)` : r.body);
        return lines.join("\n");
      }),
  };
}
