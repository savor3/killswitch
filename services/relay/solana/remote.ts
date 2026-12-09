// The hosted MCP connector for Solana (claude.ai, ChatGPT): <site>/v1/sol/mcp. Signing in is the same OAuth as on
// Base (remote.ts): the assistant is sent to the Solana app, the owner grants a new agent whose key is made here and
// kept only encrypted, and signs with Phantom to connect it. The assistant then gets the Solana wallet tools for that
// one agent. Under /v1, so the site's proxy already sends it here.
import type { Hono } from "hono";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createKillswitchSolanaAgent } from "../../../packages/sdk/solana.js";
import { registerSolanaWalletTools } from "../../../packages/mcp/solana-tools.js";
import { SERVER_INFO } from "../../../packages/mcp/tools.js";
import { db } from "../db.js";
import { ClientError } from "../guardian.js";
import { seal, unseal } from "../keystore.js";
import {
  SCOPE_NAME, baseUrl, clientOf, completeRequest, connection, internalRelay, openRequest, publicFetch, remoteNetworks, revokeConnection, tokenConnection,
  type Connection,
} from "../remote.js";
import * as sol from "./chain.js";

const MCP_PATH = "/v1/sol/mcp";

/** What the owner signs with Phantom (the Solana app builds the same text). */
export const solApproveMessage = (client: string, agentId: string, wallet: string, requestId: string) =>
  `Killswitch: connect ${client} to agent ${agentId} on Solana wallet ${wallet} (request ${requestId})`;
export const solDisconnectMessage = (client: string, id: string, wallet: string) =>
  `Killswitch: disconnect ${client} (${id}) from Solana wallet ${wallet}`;

const bytes = (sig: string) => (/^[0-9a-fA-F]{128}$/.test(sig) ? Uint8Array.from(Buffer.from(sig, "hex")) : sol.bs58.decode(sig));
function signedByOwner(message: string, signature: string, owner: PublicKey) {
  try {
    return ed25519.verify(bytes(signature), new TextEncoder().encode(message), owner.toBytes());
  } catch {
    return false;
  }
}
const walletOf = async (address: string) => {
  const p = sol.pk(address);
  const w = p && (await sol.readWallet(p));
  if (!w) throw new ClientError("not a Killswitch wallet on Solana");
  return w;
};

export function mountSolanaRemote(app: Hono) {
  remoteNetworks.solana = { mcpPath: MCP_PATH, appHash: "sol-connect-app" };

  const resourceMeta = (c: any) =>
    c.json({
      resource: `${baseUrl(c)}${MCP_PATH}`,
      authorization_servers: [baseUrl(c)],
      scopes_supported: [SCOPE_NAME],
      bearer_methods_supported: ["header"],
      resource_name: "Killswitch wallet (Solana)",
      resource_documentation: `${baseUrl(c)}/docs/connect-your-ai`,
    });
  app.get(`/.well-known/oauth-protected-resource${MCP_PATH}`, resourceMeta);

  // the agent key for this connection: made here, once; the owner grants its address on-chain
  app.post("/v1/sol/remote/requests/:id/key", (c) => {
    const r = openRequest(c.req.param("id"));
    if (r.network !== "solana") throw new ClientError(`this request is for ${r.network}`);
    if (r.key_address) return c.json({ address: r.key_address });
    const k = Keypair.generate();
    const address = k.publicKey.toBase58();
    db.prepare(`UPDATE oauth_requests SET key_address = ?, key_sealed = ? WHERE id = ?`).run(address, seal(sol.bs58.encode(k.secretKey)), r.id);
    return c.json({ address });
  });

  // the owner approves with Phantom; the agent on-chain must use the key made above
  app.post("/v1/sol/remote/requests/:id/approve", async (c) => {
    const r = openRequest(c.req.param("id"));
    if (r.network !== "solana") throw new ClientError(`this request is for ${r.network}`);
    const b = await c.req.json<{ wallet: string; agentId: string; signature: string }>().catch(() => ({}) as any);
    if (!/^[0-9a-f]{64}$/.test(b.agentId ?? "")) throw new ClientError("bad agent id");
    if (!r.key_address || !r.key_sealed) throw new ClientError("no agent key was made for this request");
    const w = await walletOf(String(b.wallet ?? ""));
    if (!signedByOwner(solApproveMessage(clientOf(r).name, b.agentId, w.address.toBase58(), r.id), String(b.signature ?? ""), w.owner)) {
      throw new ClientError("signature is not from the wallet's owner");
    }
    const agent = await sol.readAgent(w.address, Uint8Array.from(Buffer.from(b.agentId, "hex")));
    if (!agent?.exists || agent.sessionKey.toBase58() !== r.key_address) throw new ClientError("the agent on-chain does not use this connection's key; grant it first");
    return c.json({ redirect: completeRequest(c, r, w.address.toBase58(), b.agentId) });
  });

  // the MCP endpoint: this connection's agent, with the Solana wallet tools
  app.all(MCP_PATH, async (c) => {
    const auth = c.req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const meta = `${baseUrl(c)}/.well-known/oauth-protected-resource${MCP_PATH}`;
    const deny = (why?: string) =>
      c.json({ error: "unauthorized" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${meta}"${why ? `, error="invalid_token", error_description="${why}"` : ""}`,
      });
    if (!token) return deny();
    const t = tokenConnection(token);
    if ("why" in t) return deny(t.why);
    if (t.conn.network !== "solana") return deny(`this connection is for Base: use ${baseUrl(c)}/mcp`);
    const agent = createKillswitchSolanaAgent({ relayUrl: internalRelay(), wallet: t.conn.account, agentId: t.conn.agent_id, sessionKey: unseal(t.conn.key_sealed) });
    const server = new McpServer(SERVER_INFO);
    // the hosted server fetches x402 sites for the AI: only public addresses (as on Base)
    registerSolanaWalletTools(server, agent, { fetch: publicFetch });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw, {
      authInfo: { token, clientId: t.row.client_id, scopes: [SCOPE_NAME], expiresAt: t.row.expires_at, resource: new URL(`${baseUrl(c)}${MCP_PATH}`) },
    });
  });

  // the owner's view: connected assistants, and cutting one off (signed with Phantom)
  app.get("/v1/sol/wallets/:wallet/connections", (c) => {
    const wallet = sol.pk(c.req.param("wallet"))?.toBase58();
    if (!wallet) throw new ClientError("bad address");
    const rows = db.prepare(`SELECT * FROM mcp_connections WHERE account = ? AND network = 'solana' AND revoked_at IS NULL ORDER BY created_at DESC`).all(wallet) as Connection[];
    return c.json({ connections: rows.map((r) => ({ id: r.id, client: r.client_name, agentId: r.agent_id, createdAt: r.created_at, lastUsed: r.last_used })) });
  });

  app.post("/v1/sol/wallets/:wallet/connections/:id/revoke", async (c) => {
    const w = await walletOf(c.req.param("wallet"));
    const conn = connection(c.req.param("id"));
    if (!conn || conn.network !== "solana" || conn.account !== w.address.toBase58()) throw new ClientError("unknown connection");
    const b = await c.req.json<{ signature: string }>().catch(() => ({}) as any);
    if (!signedByOwner(solDisconnectMessage(conn.client_name, conn.id, conn.account), String(b.signature ?? ""), w.owner)) {
      throw new ClientError("signature is not from the wallet's owner");
    }
    revokeConnection(conn.id);
    return c.json({ disconnected: conn.id, agentId: conn.agent_id });
  });
}
