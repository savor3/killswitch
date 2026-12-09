// The Killswitch wallet actions on Solana, once, for every integration (MCP, AgentKit): what each action is called,
// what the model is told, what it takes, and what it does and says back. Same names as on Base (wallet_status,
// wallet_send, wallet_swap), so an assistant uses them the same way. Inputs are plain field descriptions (see
// actions.ts), so each adapter builds its own schema.
import type { ActionSpec } from "./actions.js";
import type { KillswitchSolanaAgent, SolanaOpResult } from "./solana.js";

export const SOLANA_ACTIONS = {
  status: {
    name: "wallet_status",
    description:
      "Show what this agent is allowed to do with the user's Killswitch wallet on Solana: active/paused, whether it may pay or swap, spending caps and how much is left, plus wallet balances. Call this before spending.",
    fields: {},
  },
  send: {
    name: "wallet_send",
    description:
      "Send tokens from the user's Killswitch wallet on Solana to a Solana address. Only for payments agents; subject to the owner's caps and guardian review. Always state the real reason in `reason`.",
    fields: {
      token: { description: "Token symbol, e.g. USDC" },
      to: { description: "Recipient Solana address (base58)" },
      amount: { description: 'Amount in whole units, e.g. "12.5"' },
      reason: { description: "Why you are sending this, in plain words" },
    },
  },
  swap: {
    name: "wallet_swap",
    description:
      "Swap tokens inside the user's Killswitch wallet on Solana (e.g. USDC → SOL), at the current price with a small slippage limit. Only for trading or auto-buy agents, and only into the tokens the owner allowed. Always state the real reason in `reason`.",
    fields: {
      sell: { description: "Token to pay with, e.g. USDC" },
      buy: { description: "Token to buy, e.g. SOL" },
      amount: { description: 'How much to sell, in whole units, e.g. "10"' },
      reason: { description: "Why you are swapping, in plain words" },
      maxSlippagePct: { description: 'Most you accept below the current price, in percent (default "1")', optional: true },
    },
  },
} satisfies Record<string, ActionSpec>;

/** What a result means, for the model: do not retry a block, tell the user about a hold or a pause. */
export function explainSolana(r: SolanaOpResult) {
  const lines = [`status: ${r.status}`];
  if (r.status === "confirmed") lines.push(`done.${r.got ? ` Got ${r.got}.` : ""} Solana transaction ${r.tx}`);
  if (r.status === "held") lines.push("The wallet owner must approve this. Do not retry; tell the user it is waiting for approval in the Killswitch app.");
  if (r.status === "blocked" || r.status === "rejected") lines.push("This is NOT allowed. Do not retry or try to work around it; report it to the user.");
  if (r.paused) lines.push("Your permission has been PAUSED by the guardian. Stop using the wallet and tell the user.");
  if (r.reasons?.length) lines.push("reasons:", ...r.reasons.map((x) => `- ${x}`));
  if (r.remaining) lines.push(`remaining allowance this period: ${Object.values(r.remaining).join(", ")}`);
  return lines.join("\n");
}

/** The three actions, as functions that return what the model should read (errors included, never thrown). */
export function solanaWalletActions(agent: KillswitchSolanaAgent) {
  const safe = async (f: () => Promise<string>) => {
    try {
      return await f();
    } catch (e) {
      return `error: ${(e as Error).message}`;
    }
  };
  return {
    status: () =>
      safe(async () => {
        const [s, b] = await Promise.all([agent.status(), agent.balances()]);
        return JSON.stringify(
          {
            network: "Solana", agent: s.label, kind: s.kind,
            may: s.kind === "trader" ? "swap (both ways), not send" : s.kind === "autobuy" ? `only buy ${s.swap?.buy?.join(", ") ?? "SOL"}, never sell or send` : "send payments, not swap",
            active: s.active, paused: s.paused, killed: s.killed, expires: new Date(s.validUntil * 1000).toISOString(),
            caps: (s.limits ?? []).map((l: any) => `${l.text} used this period (guardian co-signs single amounts above ${Number(l.cosignAbove) / 10 ** l.decimals} ${l.symbol})`),
            balances: b, networkFees: "Paid by the Killswitch relayer: the agent never needs SOL.",
          },
          null,
          2,
        );
      }),
    send: (a: { token: string; to: string; amount: string; reason: string }) => safe(async () => explainSolana(await agent.transfer(a.token, a.to, a.amount, a.reason))),
    swap: (a: { sell: string; buy: string; amount: string; reason: string; maxSlippagePct?: string | number }) =>
      safe(async () => explainSolana(await agent.swap(a.sell, a.buy, a.amount, a.reason, a.maxSlippagePct == null || a.maxSlippagePct === "" ? 1 : Number(a.maxSlippagePct)))),
  };
}
