// The Killswitch wallet tools on Solana, for an MCP assistant: check the wallet, and pay. Same names and wording as
// the Base tools (wallet_status, wallet_send), so the assistant uses them the same way.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { KillswitchSolanaAgent, SolanaOpResult } from "../sdk/solana.js";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

function explain(r: SolanaOpResult) {
  const lines = [`status: ${r.status}`];
  if (r.status === "confirmed") lines.push(`done. Solana transaction ${r.tx}`);
  if (r.status === "held") lines.push("The wallet owner must approve this payment. Do not retry; tell the user it is waiting for approval in the Killswitch app.");
  if (r.status === "blocked" || r.status === "rejected") lines.push("This payment is NOT allowed. Do not retry or try to work around it; report it to the user.");
  if (r.paused) lines.push("Your permission has been PAUSED by the guardian. Stop using the wallet and tell the user.");
  if (r.reasons?.length) lines.push("reasons:", ...r.reasons.map((x) => `- ${x}`));
  if (r.remaining) lines.push(`remaining allowance this period: ${Object.values(r.remaining).join(", ")}`);
  return lines.join("\n");
}

export function registerSolanaWalletTools(server: McpServer, agent: KillswitchSolanaAgent) {
  server.registerTool(
    "wallet_status",
    {
      description:
        "Show what this agent is allowed to do with the user's Killswitch wallet on Solana: active/paused, spending caps and how much is left, plus wallet balances. Call this before spending.",
      inputSchema: {},
    },
    async () => {
      try {
        const [s, b] = await Promise.all([agent.status(), agent.balances()]);
        return text(JSON.stringify({
          network: "Solana", agent: s.label, active: s.active, paused: s.paused, killed: s.killed, expires: new Date(s.validUntil * 1000).toISOString(),
          caps: (s.limits ?? []).map((l: any) => `${l.text} used this period (guardian co-signs single payments above ${Number(l.cosignAbove) / 10 ** l.decimals} ${l.symbol})`),
          balances: b, networkFees: "Paid by the Killswitch relayer: the agent never needs SOL.",
        }, null, 2));
      } catch (e) {
        return text(`error: ${(e as Error).message}`);
      }
    },
  );
  server.registerTool(
    "wallet_send",
    {
      description: "Send tokens from the user's Killswitch wallet on Solana to a Solana address. Subject to the owner's caps and guardian review. Always state the real reason in `reason`.",
      inputSchema: {
        token: z.string().describe("Token symbol, e.g. USDC"),
        to: z.string().describe("Recipient Solana address (base58)"),
        amount: z.string().describe('Amount in whole units, e.g. "12.5"'),
        reason: z.string().describe("Why you are sending this, in plain words"),
      },
    },
    async (a: any) => {
      try {
        return text(explain(await agent.transfer(a.token, a.to, a.amount, a.reason)));
      } catch (e) {
        return text(`error: ${(e as Error).message}`);
      }
    },
  );
}
