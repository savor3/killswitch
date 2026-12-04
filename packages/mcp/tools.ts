// The Killswitch wallet tools an AI assistant gets over MCP: the shared actions (packages/sdk/actions.ts) as MCP
// tools. Used by the local MCP server (server.ts, stdio) and the hosted one (services/relay/remote.ts, HTTP).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { KillswitchAgent } from "../sdk/index.js";
import { ACTIONS, walletActions, zodShape, type RunOptions } from "../sdk/actions.js";

export const SERVER_INFO = { name: "killswitch-wallet", version: "0.2.0" };

export type ToolOptions = RunOptions;

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export function registerWalletTools(server: McpServer, agent: KillswitchAgent, opts: ToolOptions = {}) {
  const run = walletActions(agent, opts);
  const tool = <A,>(spec: (typeof ACTIONS)[keyof typeof ACTIONS], fn: (a: A) => Promise<string>) =>
    server.registerTool(spec.name, { description: spec.description, inputSchema: zodShape(z, spec) }, async (a: any) => text(await fn(a)));
  tool(ACTIONS.status, () => run.status());
  tool(ACTIONS.send, run.send);
  tool(ACTIONS.swap, run.swap);
  tool(ACTIONS.payX402, run.payX402);
}
