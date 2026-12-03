// Killswitch MCP server: gives any MCP-capable AI agent (Claude Code, Claude Desktop, …) a wallet
// it can use ONLY within the owner's limits. Configure with env vars:
//   KS_RELAY, KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY
// (The hosted server at <site>/mcp, for claude.ai and ChatGPT, serves the same tools: see tools.ts.)
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Address, Hex } from "viem";
import { createKillswitchAgent } from "../sdk/index.js";
import { registerWalletTools, SERVER_INFO } from "./tools.js";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) {
    console.error(`Missing ${k}. Create an agent in the Killswitch dashboard and copy its settings.`);
    process.exit(1);
  }
  return v;
};

const agent = createKillswitchAgent({
  relayUrl: process.env.KS_RELAY ?? "http://localhost:8787",
  account: env("KS_ACCOUNT") as Address,
  agentId: env("KS_AGENT_ID") as Hex,
  sessionKey: env("KS_SESSION_KEY") as Hex,
});

const server = new McpServer(SERVER_INFO);
registerWalletTools(server, agent);

await server.connect(new StdioServerTransport());
console.error(`killswitch-wallet MCP ready (agent key ${agent.address})`);
