// The hosted MCP server, for assistants that connect by URL (claude.ai, ChatGPT, Claude Desktop connectors):
//   <site>/mcp               MCP over Streamable HTTP, the same wallet tools as the local server (packages/mcp/tools.ts)
//   <site>/oauth/*           OAuth 2.1 as the MCP authorization spec asks: discovery metadata (RFC 9728, RFC 8414),
//                            dynamic client registration (RFC 7591), authorization code with PKCE (S256), refresh tokens
// Signing in happens in the web app: the owner connects their wallet, a new agent is granted with limits, and the
// assistant gets a token for that one agent. The agent key is made here and kept only encrypted (keystore.ts).
import type { Hono } from "hono";
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isAddress, isHex, recoverMessageAddress, type Address, type Hex } from "viem";
import { createKillswitchAgent } from "../../packages/sdk/index.js";
import { registerWalletTools, SERVER_INFO } from "../../packages/mcp/tools.js";
import * as chain from "./chain.js";
import { db, getLabel, now } from "./db.js";
import { ClientError } from "./guardian.js";
import { keystoreReady, newAgentKey, unseal } from "./keystore.js";

db.exec(`
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_requests (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
  state TEXT, scope TEXT, created_at INTEGER NOT NULL, key_address TEXT, key_sealed TEXT, done INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  hash TEXT PRIMARY KEY, request_id TEXT NOT NULL, connection_id TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS mcp_connections (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_name TEXT NOT NULL, account TEXT NOT NULL, agent_id TEXT NOT NULL,
  key_address TEXT NOT NULL, key_sealed TEXT NOT NULL, created_at INTEGER NOT NULL, last_used INTEGER, revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_connections_account ON mcp_connections(account);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  hash TEXT PRIMARY KEY, connection_id TEXT NOT NULL, kind TEXT NOT NULL, client_id TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_tokens_connection ON oauth_tokens(connection_id);
`);
// which network a sign-in and its connection are for: base (the /mcp connector) or solana (/v1/sol/mcp)
for (const t of ["oauth_requests", "mcp_connections"]) {
  const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("network")) db.exec(`ALTER TABLE ${t} ADD COLUMN network TEXT NOT NULL DEFAULT 'base'`);
}

const ACCESS_TTL = 3600; // 1 hour
const REFRESH_TTL = 30 * 86400; // 30 days, rotated on every use
const CODE_TTL = 300; // 5 minutes
const REQUEST_TTL = 30 * 60; // the owner has 30 minutes to sign in and grant the agent
const SCOPE = "wallet";

type Client = { id: string; name: string; redirect_uris: string };
export type Request = {
  id: string; client_id: string; redirect_uri: string; code_challenge: string; state: string | null; scope: string | null;
  created_at: number; key_address: string | null; key_sealed: string | null; done: number; network: string;
};
export type Connection = {
  id: string; client_id: string; client_name: string; account: string; agent_id: string; key_address: string; key_sealed: string;
  created_at: number; last_used: number | null; revoked_at: number | null; network: string;
};

/** Other networks' hosted MCP (Solana): the path of their MCP endpoint, and the app page that grants an agent. */
export const remoteNetworks: Record<string, { mcpPath: string; appHash: string }> = {};

const rid = (n = 24) => randomBytes(n).toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");

/** This server's public address, as the assistant reached it (or KS_PUBLIC_URL). */
export function baseUrl(c: any): string {
  if (process.env.KS_PUBLIC_URL) return process.env.KS_PUBLIC_URL.replace(/\/$/, "");
  const proto = c.req.header("x-forwarded-proto") ?? new URL(c.req.url).protocol.replace(":", "");
  const host = c.req.header("x-forwarded-host") ?? c.req.header("host") ?? new URL(c.req.url).host;
  return `${proto}://${host}`;
}
export const appUrl = (c: any) => process.env.KS_APP_URL ?? `${baseUrl(c)}/app/`;
export const internalRelay = () => `http://127.0.0.1:${process.env.KS_PORT ?? 8787}`;

/** Redirect URIs a client may register: https anywhere, http only on this machine (desktop and test clients). */
function okRedirect(u: string) {
  try {
    const x = new URL(u);
    if (x.hash) return false;
    if (x.protocol === "https:") return true;
    return x.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname);
  } catch {
    return false;
  }
}

function withParams(uri: string, params: Record<string, string | null | undefined>) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}

const oauthError = (c: any, status: number, error: string, description: string) =>
  c.json({ error, error_description: description }, status, { "cache-control": "no-store" });

export function issueTokens(conn: { id: string; client_id: string }) {
  const access = rid(32);
  const refresh = rid(32);
  const t = now();
  const ins = db.prepare(`INSERT INTO oauth_tokens (hash, connection_id, kind, client_id, expires_at) VALUES (?,?,?,?,?)`);
  ins.run(sha256(access), conn.id, "access", conn.client_id, t + ACCESS_TTL);
  ins.run(sha256(refresh), conn.id, "refresh", conn.client_id, t + REFRESH_TTL);
  db.prepare(`DELETE FROM oauth_tokens WHERE expires_at < ?`).run(t);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: SCOPE };
}

// ------------------------------------------------------------------ fetching paid sites from this server
// The x402 tool fetches whatever URL the assistant names, from this server: it must never reach this machine or
// a private network (the relay, the cloud metadata service…). Public addresses only, and no redirects.
function privateIp(ip: string) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80") || v.startsWith("ff");
}

export async function publicFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const u = new URL(String(input instanceof Request ? input.url : input));
  const local = chain.dep.chainId === 31337; // a local chain's test sites run on this machine
  if (!local) {
    if (u.protocol !== "https:") throw new Error("only https sites can be paid from the hosted wallet");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const ips = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
    if (!ips.length || ips.some(privateIp)) throw new Error("that address is not a public website");
  }
  return fetch(u, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });
}

// ------------------------------------------------------------------ routes
export function mountRemote(app: Hono) {
  // ---- discovery
  const resourceMeta = (c: any) =>
    c.json({
      resource: `${baseUrl(c)}/mcp`,
      authorization_servers: [baseUrl(c)],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "Killswitch wallet",
      resource_documentation: `${baseUrl(c)}/docs/connect-your-ai`,
    });
  app.get("/.well-known/oauth-protected-resource", resourceMeta);
  app.get("/.well-known/oauth-protected-resource/mcp", resourceMeta);

  const asMeta = (c: any) => {
    const b = baseUrl(c);
    return c.json({
      issuer: b,
      authorization_endpoint: `${b}/oauth/authorize`,
      token_endpoint: `${b}/oauth/token`,
      registration_endpoint: `${b}/oauth/register`,
      revocation_endpoint: `${b}/oauth/revoke`,
      scopes_supported: [SCOPE],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
    });
  };
  app.get("/.well-known/oauth-authorization-server", asMeta);
  app.get("/.well-known/oauth-authorization-server/mcp", asMeta);

  // ---- dynamic client registration (RFC 7591): public clients, PKCE only
  app.post("/oauth/register", async (c) => {
    const b = await c.req.json().catch(() => null);
    const uris: unknown = b?.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === "string" && okRedirect(u))) {
      return oauthError(c, 400, "invalid_redirect_uri", "redirect_uris must be https URLs (or http on localhost)");
    }
    const name = String(b?.client_name ?? "AI assistant").replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 60) || "AI assistant";
    const id = `ks_${rid(18)}`;
    const t = now();
    db.prepare(`INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?,?,?,?)`).run(id, name, JSON.stringify(uris), t);
    return c.json(
      {
        client_id: id, client_id_issued_at: t, client_name: name, redirect_uris: uris,
        token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: SCOPE,
      },
      201,
    );
  });

  // ---- authorization: hand the owner to the web app to sign in and grant the agent
  app.get("/oauth/authorize", (c) => {
    const q = c.req.query();
    const client = db.prepare(`SELECT * FROM oauth_clients WHERE id = ?`).get(q.client_id ?? "") as Client | undefined;
    // a bad client or redirect URI is never redirected to (RFC 6749 §4.1.2.1)
    if (!client) return c.text("Unknown client. Add the connector again from your AI app.", 400);
    if (!q.redirect_uri || !(JSON.parse(client.redirect_uris) as string[]).includes(q.redirect_uri)) {
      return c.text("This redirect address was not registered by the client.", 400);
    }
    const fail = (error: string, d: string) => c.redirect(withParams(q.redirect_uri, { error, error_description: d, state: q.state }));
    if (q.response_type !== "code") return fail("unsupported_response_type", "only the code flow is supported");
    if (!q.code_challenge || q.code_challenge_method !== "S256") return fail("invalid_request", "PKCE with S256 is required");
    const resource = (q.resource ?? "").replace(/\/$/, "");
    const network = !resource || resource === `${baseUrl(c)}/mcp` ? "base" : Object.entries(remoteNetworks).find(([, n]) => resource === `${baseUrl(c)}${n.mcpPath}`)?.[0];
    if (!network) return fail("invalid_target", "unknown resource");
    if (!keystoreReady()) return fail("temporarily_unavailable", "hosted connections are not enabled on this server");
    const id = rid(18);
    db.prepare(`INSERT INTO oauth_requests (id, client_id, redirect_uri, code_challenge, state, scope, created_at, network) VALUES (?,?,?,?,?,?,?,?)`)
      .run(id, client.id, q.redirect_uri, q.code_challenge, q.state ?? null, q.scope ?? SCOPE, now(), network);
    return c.redirect(`${appUrl(c)}#${network === "base" ? "connect-app" : remoteNetworks[network].appHash}=${id}`);
  });


  // the web app shows who is asking
  app.get("/v1/remote/requests/:id", (c) => {
    const r = openRequest(c.req.param("id"));
    return c.json({ id: r.id, client: clientOf(r).name, redirectHost: new URL(r.redirect_uri).host, keyAddress: r.key_address, expiresAt: r.created_at + REQUEST_TTL, network: r.network });
  });

  // the agent key for this connection: made here, once; the owner grants its address on-chain
  app.post("/v1/remote/requests/:id/key", (c) => {
    const r = openRequest(c.req.param("id"));
    if (r.network !== "base") throw new ClientError(`this request is for ${r.network}`);
    if (r.key_address) return c.json({ address: r.key_address });
    const k = newAgentKey();
    db.prepare(`UPDATE oauth_requests SET key_address = ?, key_sealed = ? WHERE id = ?`).run(k.address, k.sealed, r.id);
    return c.json({ address: k.address });
  });

  // the owner approves: their signature, and the agent on-chain must use the key made above
  app.post("/v1/remote/requests/:id/approve", async (c) => {
    const r = openRequest(c.req.param("id"));
    if (r.network !== "base") throw new ClientError(`this request is for ${r.network}`);
    const b = await c.req.json<{ account: string; agentId: string; signature: string }>();
    if (!isAddress(b.account ?? "") || !isHex(b.agentId ?? "") || b.agentId.length !== 66) throw new ClientError("bad account or agent id");
    if (!r.key_address || !r.key_sealed) throw new ClientError("no agent key was made for this request");
    const account = b.account as Address;
    const client = clientOf(r);
    const { owner } = await chain.readAccount(account).catch(() => {
      throw new ClientError("not a Killswitch account");
    });
    const message = approveMessage(client.name, b.agentId, account, r.id);
    const signer = await recoverMessageAddress({ message, signature: b.signature as Hex }).catch(() => null);
    if (!signer || signer.toLowerCase() !== owner.toLowerCase()) throw new ClientError("signature is not from the wallet's owner");
    const agent = await chain.readAgent(account, b.agentId as Hex);
    if (!agent.exists || agent.sessionKey.toLowerCase() !== r.key_address.toLowerCase()) {
      throw new ClientError("the agent on-chain does not use this connection's key; grant it first");
    }
    return c.json({ redirect: completeRequest(c, r, account.toLowerCase(), b.agentId) });
  });

  app.post("/v1/remote/requests/:id/deny", (c) => {
    const r = openRequest(c.req.param("id"));
    db.prepare(`UPDATE oauth_requests SET done = 1, key_sealed = NULL WHERE id = ?`).run(r.id);
    return c.json({ redirect: withParams(r.redirect_uri, { error: "access_denied", error_description: "the owner declined", state: r.state }) });
  });

  // ---- token endpoint
  app.post("/oauth/token", async (c) => {
    const ct = c.req.header("content-type") ?? "";
    const b: Record<string, string> = ct.includes("application/json")
      ? await c.req.json().catch(() => ({}))
      : Object.fromEntries(Object.entries(await c.req.parseBody().catch(() => ({}))).map(([k, v]) => [k, String(v)]));
    const t = now();

    if (b.grant_type === "authorization_code") {
      const code = db.prepare(`SELECT * FROM oauth_codes WHERE hash = ?`).get(sha256(b.code ?? "")) as
        | { hash: string; request_id: string; connection_id: string; expires_at: number; used: number }
        | undefined;
      if (!code || code.used || code.expires_at < t) return oauthError(c, 400, "invalid_grant", "the code is invalid, used or expired");
      db.prepare(`UPDATE oauth_codes SET used = 1 WHERE hash = ?`).run(code.hash);
      const r = db.prepare(`SELECT * FROM oauth_requests WHERE id = ?`).get(code.request_id) as Request;
      if (b.client_id !== r.client_id) return oauthError(c, 400, "invalid_grant", "the code was issued to another client");
      if (b.redirect_uri && b.redirect_uri !== r.redirect_uri) return oauthError(c, 400, "invalid_grant", "redirect_uri does not match");
      if (!b.code_verifier || sha256(b.code_verifier) !== r.code_challenge) return oauthError(c, 400, "invalid_grant", "PKCE verification failed");
      const conn = connection(code.connection_id);
      if (!conn) return oauthError(c, 400, "invalid_grant", "the connection was removed");
      return c.json(issueTokens(conn), 200, { "cache-control": "no-store" });
    }

    if (b.grant_type === "refresh_token") {
      const old = db.prepare(`SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'`).get(sha256(b.refresh_token ?? "")) as
        | { hash: string; connection_id: string; client_id: string; expires_at: number }
        | undefined;
      if (!old || old.expires_at < t || (b.client_id && b.client_id !== old.client_id)) return oauthError(c, 400, "invalid_grant", "the refresh token is invalid or expired");
      db.prepare(`DELETE FROM oauth_tokens WHERE hash = ?`).run(old.hash); // rotation: each refresh token works once
      const conn = connection(old.connection_id);
      if (!conn) return oauthError(c, 400, "invalid_grant", "the connection was removed");
      return c.json(issueTokens(conn), 200, { "cache-control": "no-store" });
    }
    return oauthError(c, 400, "unsupported_grant_type", "use authorization_code or refresh_token");
  });

  // RFC 7009: the assistant may revoke its own token
  app.post("/oauth/revoke", async (c) => {
    const b = Object.fromEntries(Object.entries(await c.req.parseBody().catch(() => ({}))).map(([k, v]) => [k, String(v)]));
    if (b.token) db.prepare(`DELETE FROM oauth_tokens WHERE hash = ?`).run(sha256(b.token));
    return c.body(null, 200);
  });

  // ---- the MCP endpoint
  app.all("/mcp", async (c) => {
    const auth = c.req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const meta = `${baseUrl(c)}/.well-known/oauth-protected-resource/mcp`;
    const deny = (why?: string) =>
      c.json({ error: "unauthorized" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${meta}"${why ? `, error="invalid_token", error_description="${why}"` : ""}`,
      });
    if (!token) return deny();
    const row = db.prepare(`SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'access'`).get(sha256(token)) as
      | { connection_id: string; client_id: string; expires_at: number }
      | undefined;
    if (!row || row.expires_at < now()) return deny("the access token is invalid or expired");
    const conn = connection(row.connection_id);
    if (!conn) return deny("this connection was removed by the wallet owner");
    if (conn.network !== "base") return deny(`this connection is for ${conn.network}: use ${baseUrl(c)}${remoteNetworks[conn.network]?.mcpPath ?? "/mcp"}`);
    db.prepare(`UPDATE mcp_connections SET last_used = ? WHERE id = ?`).run(now(), conn.id);

    const agent = createKillswitchAgent({
      relayUrl: internalRelay(),
      account: conn.account as Address,
      agentId: conn.agent_id as Hex,
      sessionKey: unseal(conn.key_sealed),
    });
    const server = new McpServer(SERVER_INFO);
    registerWalletTools(server, agent, { fetch: publicFetch });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw, {
      authInfo: { token, clientId: row.client_id, scopes: [SCOPE], expiresAt: row.expires_at, resource: new URL(`${baseUrl(c)}/mcp`) },
    });
  });

  // ---- the owner's view: connected assistants, and cutting one off
  app.get("/v1/accounts/:account/connections", (c) => {
    const account = c.req.param("account").toLowerCase();
    if (!isAddress(account)) throw new ClientError("bad address");
    const rows = db.prepare(`SELECT * FROM mcp_connections WHERE account = ? AND network = 'base' AND revoked_at IS NULL ORDER BY created_at DESC`).all(account) as Connection[];
    return c.json({
      connections: rows.map((r) => ({
        id: r.id, client: r.client_name, agentId: r.agent_id, label: getLabel(r.account, r.agent_id) ?? "agent",
        createdAt: r.created_at, lastUsed: r.last_used,
      })),
    });
  });

  app.post("/v1/accounts/:account/connections/:id/revoke", async (c) => {
    const account = c.req.param("account");
    if (!isAddress(account)) throw new ClientError("bad address");
    const conn = connection(c.req.param("id"));
    if (!conn || conn.account !== account.toLowerCase()) throw new ClientError("unknown connection");
    const b = await c.req.json<{ signature: string }>();
    const { owner } = await chain.readAccount(account as Address);
    const signer = await recoverMessageAddress({ message: disconnectMessage(conn.client_name, conn.id, account), signature: b.signature as Hex }).catch(() => null);
    if (!signer || signer.toLowerCase() !== owner.toLowerCase()) throw new ClientError("signature is not from the wallet's owner");
    // cut off at once, and shred the key: nothing can sign as this agent from here any more
    db.prepare(`UPDATE mcp_connections SET revoked_at = ?, key_sealed = '' WHERE id = ?`).run(now(), conn.id);
    db.prepare(`DELETE FROM oauth_tokens WHERE connection_id = ?`).run(conn.id);
    return c.json({ disconnected: conn.id, agentId: conn.agent_id });
  });
}

export function connection(id: string): Connection | null {
  const c = db.prepare(`SELECT * FROM mcp_connections WHERE id = ?`).get(id) as Connection | undefined;
  return c && !c.revoked_at && c.key_sealed ? c : null;
}

/** A sign-in request still open (30 minutes), or a clear error. */
export function openRequest(id: string): Request {
  const r = db.prepare(`SELECT * FROM oauth_requests WHERE id = ?`).get(id) as Request | undefined;
  if (!r || r.done || now() - r.created_at > REQUEST_TTL) throw new ClientError("this sign-in request has expired; start again from your AI app");
  return r;
}
export const clientOf = (r: Request) => db.prepare(`SELECT * FROM oauth_clients WHERE id = ?`).get(r.client_id) as Client;

/** The owner approved: the connection is made (it keeps the sealed key), and the assistant gets its one-time code. */
export function completeRequest(c: any, r: Request, account: string, agentId: string): string {
  const client = clientOf(r);
  const connId = rid(12);
  db.prepare(`INSERT INTO mcp_connections (id, client_id, client_name, account, agent_id, key_address, key_sealed, created_at, network) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(connId, client.id, client.name, account, agentId, r.key_address, r.key_sealed, now(), r.network);
  db.prepare(`UPDATE oauth_requests SET done = 1, key_sealed = NULL WHERE id = ?`).run(r.id);
  const code = rid(32);
  db.prepare(`INSERT INTO oauth_codes (hash, request_id, connection_id, expires_at) VALUES (?,?,?,?)`).run(sha256(code), r.id, connId, now() + CODE_TTL);
  return withParams(r.redirect_uri, { code, state: r.state, iss: baseUrl(c) });
}

/** The connection behind a bearer token on an MCP request, or why not. */
export function tokenConnection(token: string): { conn: Connection; row: { client_id: string; expires_at: number } } | { why: string } {
  const row = db.prepare(`SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'access'`).get(sha256(token)) as
    | { connection_id: string; client_id: string; expires_at: number }
    | undefined;
  if (!row || row.expires_at < now()) return { why: "the access token is invalid or expired" };
  const conn = connection(row.connection_id);
  if (!conn) return { why: "this connection was removed by the wallet owner" };
  db.prepare(`UPDATE mcp_connections SET last_used = ? WHERE id = ?`).run(now(), conn.id);
  return { conn, row };
}

/** Cut a connection off at once and shred its key. */
export function revokeConnection(id: string) {
  db.prepare(`UPDATE mcp_connections SET revoked_at = ?, key_sealed = '' WHERE id = ?`).run(now(), id);
  db.prepare(`DELETE FROM oauth_tokens WHERE connection_id = ?`).run(id);
}
export const SCOPE_NAME = SCOPE;

/** What the owner signs, in words, to connect an assistant (the web app builds the same text). */
export const approveMessage = (client: string, agentId: string, account: string, requestId: string) =>
  `Killswitch: connect ${client} to agent ${agentId} on wallet ${account} (request ${requestId})`;
export const disconnectMessage = (client: string, id: string, account: string) =>
  `Killswitch: disconnect ${client} (${id}) from wallet ${account}`;
