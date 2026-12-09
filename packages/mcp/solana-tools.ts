// The Killswitch wallet tools on Solana, for an MCP assistant: the shared Solana actions (packages/sdk/solana-actions.ts)
// as MCP tools. Same names and wording as the Base tools (wallet_status, wallet_send, wallet_swap).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { zodShape } from "../sdk/actions.js";
import { SOLANA_ACTIONS, solanaWalletActions } from "../sdk/solana-actions.js";
import type { KillswitchSolanaAgent } from "../sdk/solana.js";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export function registerSolanaWalletTools(server: McpServer, agent: KillswitchSolanaAgent, opts: { fetch?: typeof fetch } = {}) {
  const run = solanaWalletActions(agent, opts);
  const tool = <A,>(spec: (typeof SOLANA_ACTIONS)[keyof typeof SOLANA_ACTIONS], fn: (a: A) => Promise<string>) =>
    server.registerTool(spec.name, { description: spec.description, inputSchema: zodShape(z, spec) }, async (a: any) => text(await fn(a)));
  tool(SOLANA_ACTIONS.status, () => run.status());
  tool(SOLANA_ACTIONS.send, run.send);
  tool(SOLANA_ACTIONS.swap, run.swap);
  tool(SOLANA_ACTIONS.payX402, run.payX402);
}
