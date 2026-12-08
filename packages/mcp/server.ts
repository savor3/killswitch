// Killswitch MCP server: gives any MCP-capable AI agent (Claude Code, Claude Desktop, …) a wallet
// it can use ONLY within the owner's limits. Configure with env vars:
//   KS_RELAY, KS_ACCOUNT, KS_AGENT_ID, KS_SESSION_KEY        (Base)
//   KS_CHAIN=solana, KS_RELAY, KS_SOL_WALLET, KS_SOL_AGENT_ID, KS_SOL_SESSION_KEY   (Solana)
// (The hosted server at <site>/mcp, for claude.ai and ChatGPT, serves the same tools: see tools.ts.)
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Address, Hex } from "viem";
import { createKillswitchAgent } from "../sdk/index.js";
import { registerWalletTools, SERVER_INFO } from "./tools.js";
// static, not import(): a lazily loaded module makes the bundle (dist/mcp/server.mjs) start up in the wrong order
import { createKillswitchSolanaAgent } from "../sdk/solana.js";
import { registerSolanaWalletTools } from "./solana-tools.js";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) {
    console.error(`Missing ${k}. Create an agent in the Killswitch dashboard and copy its settings.`);
    process.exit(1);
  }
  return v;
};

const server = new McpServer(SERVER_INFO);
if ((process.env.KS_CHAIN ?? "").toLowerCase() === "solana") {
  // Solana: KS_RELAY, KS_SOL_WALLET, KS_SOL_AGENT_ID, KS_SOL_SESSION_KEY
  const agent = createKillswitchSolanaAgent({
    relayUrl: process.env.KS_RELAY ?? "http://localhost:8787",
    wallet: env("KS_SOL_WALLET"),
    agentId: env("KS_SOL_AGENT_ID"),
    sessionKey: env("KS_SOL_SESSION_KEY"),
  });
  registerSolanaWalletTools(server, agent);
  await server.connect(new StdioServerTransport());
  console.error(`killswitch-wallet MCP ready on Solana (agent key ${agent.address})`);
} else {
  const agent = createKillswitchAgent({
    relayUrl: process.env.KS_RELAY ?? "http://localhost:8787",
    account: env("KS_ACCOUNT") as Address,
    agentId: env("KS_AGENT_ID") as Hex,
    sessionKey: env("KS_SESSION_KEY") as Hex,
  });
  registerWalletTools(server, agent);
  await server.connect(new StdioServerTransport());
  console.error(`killswitch-wallet MCP ready (agent key ${agent.address})`);
}
