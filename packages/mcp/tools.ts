// The Killswitch wallet tools an AI assistant gets over MCP. One definition, used by the local MCP server
// (packages/mcp/server.ts, stdio) and the hosted one (services/relay/remote.ts, Streamable HTTP).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isAddress, type Address } from "viem";
import type { KillswitchAgent, OpResult } from "../sdk/index.js";

export const SERVER_INFO = { name: "killswitch-wallet", version: "0.2.0" };

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });

function explain(r: OpResult) {
  const lines = [`status: ${r.status}`];
  if (r.status === "confirmed") lines.push(`done. tx ${r.txHash}`);
  if (r.status === "held") lines.push("The wallet owner must approve this operation. Do not retry; tell the user it is waiting for approval.");
  if (r.status === "blocked" || r.status === "rejected") lines.push("This operation is NOT allowed. Do not retry or try to work around it; report it to the user.");
  if (r.paused) lines.push("Your permission has been PAUSED by the guardian. Stop using the wallet and tell the user.");
  if (r.reasons?.length) lines.push("reasons:", ...r.reasons.map((x) => `- ${x}`));
  if (r.remaining) lines.push(`remaining allowance this period: ${Object.values(r.remaining).join(", ")}`);
  return lines.join("\n");
}

export type ToolOptions = {
  /** How the x402 tool fetches a site. The hosted server passes one that refuses private and internal addresses. */
  fetch?: typeof fetch;
};

export function registerWalletTools(server: McpServer, agent: KillswitchAgent, opts: ToolOptions = {}) {
  server.registerTool(
    "wallet_status",
    {
      description:
        "Show what this agent is allowed to do with the user's wallet: active/paused, allowed actions, spending caps and how much is left, plus wallet balances. Call this before spending.",
      inputSchema: {},
    },
    async () => {
      const [s, b] = await Promise.all([agent.status(), agent.balances()]);
      return text({
        agent: s.label,
        active: s.active,
        paused: s.paused,
        killed: s.killed,
        expires: new Date(s.validUntil * 1000).toISOString(),
        allowed: s.rules.map((r: any) => r.name),
        caps: s.limits.map((l: any) => `${l.text} used this period (guardian co-signs single ops above ${(Number(l.cosignAbove) / 10 ** l.decimals)} ${l.symbol})`),
        balances: b,
        networkFees: "Paid by the Killswitch relayer. This wallet needs no ETH for gas; the agent never pays fees.",
      });
    },
  );

  server.registerTool(
    "wallet_send",
    {
      description: "Send tokens from the user's wallet. Subject to the owner's caps and guardian review. Always state the real reason in `reason`.",
      inputSchema: {
        token: z.string().describe("Token symbol, e.g. USDC"),
        to: z.string().describe("Recipient address (0x…)"),
        amount: z.string().describe("Amount in whole units, e.g. \"12.5\""),
        reason: z.string().describe("Why you are sending this, in plain words"),
      },
    },
    async ({ token, to, amount, reason }) => {
      if (!isAddress(to)) return text("invalid recipient address");
      try {
        return text(explain(await agent.transfer(token, to as Address, amount, reason)));
      } catch (e) {
        return text(`error: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    "wallet_swap",
    {
      description: "Swap one token for another on the approved exchange (e.g. USDC → WETH). Subject to the owner's caps and guardian review.",
      inputSchema: {
        from: z.string().describe("Token to sell, e.g. USDC"),
        to: z.string().describe("Token to buy, e.g. WETH"),
        amount: z.string().describe("Amount of `from` to sell, in whole units"),
        reason: z.string().describe("Why you are making this trade"),
      },
    },
    async ({ from, to, amount, reason }) => {
      try {
        return text(explain(await agent.swap(from, to, amount, reason)));
      } catch (e) {
        return text(`error: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    "wallet_pay_x402",
    {
      description:
        "Fetch a paid web resource or API that charges per request with x402 (it answers HTTP 402 Payment Required). " +
        "The price the site asks is paid from the user's wallet only if the owner's caps and guardian review allow it, " +
        "and the response is returned. Use it when a site or API asks for payment; set maxAmount to the most you would pay.",
      inputSchema: {
        url: z.string().describe("The URL to fetch, e.g. https://api.example.com/report"),
        method: z.string().optional().describe("HTTP method, default GET"),
        body: z.string().optional().describe("Request body for POST/PUT, as text (e.g. JSON)"),
        maxAmount: z.string().optional().describe("The most this one request may cost, in whole token units, e.g. \"0.10\""),
        reason: z.string().describe("Why you are buying this, in plain words"),
      },
    },
    async ({ url, method, body, maxAmount, reason }) => {
      try {
        new URL(url);
      } catch {
        return text("invalid url");
      }
      try {
        const headers = body ? { "content-type": "application/json" } : undefined;
        const r = await agent.payX402(url, { method, body, headers, maxAmount, reason, waitForApprovalMs: 90_000, fetch: opts.fetch });
        const lines = [r.paid ? `paid ${r.price} to ${r.payTo}` : r.note ?? `not paid (HTTP ${r.status})`];
        if (r.op && !r.paid) lines.push(explain(r.op));
        if (r.op?.status === "held") lines.push("The owner has not decided yet. Tell the user the payment is waiting for approval in the Killswitch dashboard.");
        if (r.settlement?.transaction) lines.push(`settled on-chain: ${r.settlement.transaction}`);
        if (r.body) lines.push(`HTTP ${r.status} response:`, r.body.length > 6000 ? `${r.body.slice(0, 6000)}\n… (truncated)` : r.body);
        return text(lines.join("\n"));
      } catch (e) {
        return text(`error: ${(e as Error).message}`);
      }
    },
  );
}
