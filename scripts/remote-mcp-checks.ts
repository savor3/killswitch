// The hosted MCP server, end to end, with the official MCP client and its OAuth support: the same steps claude.ai
// and ChatGPT take (discovery, dynamic client registration, PKCE, tokens), with the owner's part done here as the
// web app does it (agent key made by the relay, the agent granted on-chain, the owner's signature).
//   1. no token: 401 pointing at the OAuth metadata          4. a used code can't be used again
//   2. sign in, connect, list the tools                       5. the owner disconnects: the assistant is cut off
//   3. check the wallet and pay through the hosted server
// Local:  npx tsx scripts/remote-mcp-checks.ts     (KS_RELAY to point elsewhere; KS_OWNER_KEY off the local chain)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createPublicClient, createWalletClient, http, keccak256, parseEther, parseUnits, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { KillswitchAccountAbi, KillswitchFactoryAbi, MockERC20Abi } from "../shared/abi.js";
import { ANVIL_KEYS, type Deployment } from "../shared/protocol.js";

const RELAY = (process.env.KS_RELAY ?? "http://localhost:8787").replace(/\/$/, "");
const dep: Deployment = JSON.parse(readFileSync(process.env.KS_DEPLOYMENT ?? "deployments/current.json", "utf8"));
const rpc = process.env.KS_RPC ?? dep.rpc;
const chain = { id: dep.chainId, name: `chain-${dep.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 500 });
const ownerKey = (process.env.KS_OWNER_KEY as Hex | undefined) ?? (dep.chainId === 31337 ? ANVIL_KEYS.owner : undefined);
if (!ownerKey) throw new Error("KS_OWNER_KEY is required off the local chain");
const owner = privateKeyToAccount(ownerKey);
const ownerWallet = createWalletClient({ account: owner, chain, transport: http(rpc) });
const { USDC } = dep.tokens;

const results: { test: string; pass: boolean; got: string }[] = [];
const record = (test: string, pass: boolean, got: string) => {
  results.push({ test, pass, got });
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const j = async <T,>(path: string, init?: RequestInit) => {
  const r = await fetch(RELAY + path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const b = await r.json();
  if (!r.ok) throw new Error(b.error ?? r.statusText);
  return b as T;
};
async function ownerTx(address: Address, abi: any, functionName: string, args: unknown[]) {
  const hash = await ownerWallet.writeContract({ address, abi, functionName, args } as any);
  if ((await pub.waitForTransactionReceipt({ hash })).status !== "success") throw new Error(`${functionName} reverted`);
}

// ───────────────────────────── a wallet with 100 USDC
const cfg = await j<any>("/v1/config");
console.log(`Killswitch hosted MCP checks · chain ${dep.chainId} · ${RELAY}`);
// off the local chain the test owner pays its own gas: KS_FUNDER_KEY tops it up if it is low
if (dep.chainId !== 31337 && (await pub.getBalance({ address: owner.address })) < parseEther("0.002")) {
  if (!process.env.KS_FUNDER_KEY) throw new Error("the test owner needs gas: set KS_FUNDER_KEY or fund it");
  const funder = createWalletClient({ account: privateKeyToAccount(process.env.KS_FUNDER_KEY as Hex), chain, transport: http(rpc) });
  await pub.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: owner.address, value: parseEther("0.002") }) });
  console.log("funded the test owner with 0.002 ETH");
}
await ownerTx(dep.factory, KillswitchFactoryAbi, "createAccount", [cfg.guardian, keccak256(toHex(`remote-${Date.now()}`))]);
const accounts = await pub.readContract({ address: dep.factory, abi: KillswitchFactoryAbi, functionName: "accountsOf", args: [owner.address] });
const account = accounts[accounts.length - 1];
await ownerTx(USDC.address, MockERC20Abi, "mint", [account, parseUnits("100", USDC.decimals)]);
console.log(`wallet ${account} · 100 USDC`);

// ───────────────────────────── 1. no token
console.log(`\n[1] NO TOKEN: the server asks for sign-in and says where`);
const anon = await fetch(`${RELAY}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
const www = anon.headers.get("www-authenticate") ?? "";
const prm = await j<any>("/.well-known/oauth-protected-resource/mcp");
const asm = await j<any>("/.well-known/oauth-authorization-server");
record("401 + discovery", anon.status === 401 && www.includes("resource_metadata=") && prm.authorization_servers?.length === 1 && asm.code_challenge_methods_supported?.includes("S256"),
  `HTTP ${anon.status}; ${www.slice(0, 80)}…; PKCE ${asm.code_challenge_methods_supported}`);

// ───────────────────────────── 2. the assistant signs in (official client), the owner approves (as the web app does)
console.log(`\n[2] SIGN IN: registration, PKCE, the owner grants an agent and approves`);
const REDIRECT = "http://localhost:33418/oauth/callback";
let clientInfo: OAuthClientInformationMixed | undefined;
let tokens: OAuthTokens | undefined;
let verifier = "";
let authUrl: URL | null = null;
const provider: OAuthClientProvider = {
  get redirectUrl() { return REDIRECT; },
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: "Test assistant", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  },
  clientInformation: () => clientInfo,
  saveClientInformation: (x) => { clientInfo = x; },
  tokens: () => tokens,
  saveTokens: (t) => { tokens = t; },
  redirectToAuthorization: (u) => { authUrl = u; },
  saveCodeVerifier: (v) => { verifier = v; },
  codeVerifier: () => verifier,
};
let transport = new StreamableHTTPClientTransport(new URL(`${RELAY}/mcp`), { authProvider: provider });
let client = new Client({ name: "test-assistant", version: "1" });
await client.connect(transport).catch(() => {}); // the client discovers, registers, and wants the browser to open authUrl
if (!authUrl) throw new Error("the client was not sent to sign in");
// the browser: /oauth/authorize answers with the web app's sign-in page
const hop = await fetch(authUrl, { redirect: "manual" });
const reqId = (hop.headers.get("location") ?? "").match(/#connect-app=([\w-]+)$/)?.[1];
if (!reqId) throw new Error(`authorize did not hand over to the web app: ${hop.status} ${hop.headers.get("location")}`);
const req = await j<any>(`/v1/remote/requests/${reqId}`);
console.log(`   "${req.client}" asks to connect (back to ${req.redirectHost})`);
// the web app: the relay makes the key; the owner grants it (pay-per-use, 5 USDC/day) and signs the approval
const { address: keyAddress } = await j<{ address: Address }>(`/v1/remote/requests/${reqId}/key`, { method: "POST" });
const agentId = keccak256(toHex(`remote-agent-${Date.now()}`));
await ownerTx(account, KillswitchAccountAbi, "grant", [agentId, req.client, keyAddress, Math.floor(Date.now() / 1000) + 30 * 86400,
  [{ target: USDC.address, selector: "0xa9059cbb" }],
  [{ token: USDC.address, maxPerPeriod: parseUnits("5", USDC.decimals), cosignAbove: parseUnits("2", USDC.decimals), period: 86400 }]]);
const signature = await owner.signMessage({ message: `Killswitch: connect ${req.client} to agent ${agentId} on wallet ${account} (request ${reqId})` });
const { redirect } = await j<{ redirect: string }>(`/v1/remote/requests/${reqId}/approve`, { method: "POST", body: JSON.stringify({ account, agentId, signature }) });
const code = new URL(redirect).searchParams.get("code")!;
// back in the assistant: exchange the code (PKCE), then connect for real
await transport.finishAuth(code);
transport = new StreamableHTTPClientTransport(new URL(`${RELAY}/mcp`), { authProvider: provider });
client = new Client({ name: "test-assistant", version: "1" });
await client.connect(transport);
const tools = (await client.listTools()).tools.map((t) => t.name);
record("Sign in + tools", tools.length === 4 && tools.includes("wallet_pay_x402") && !!tokens?.refresh_token, `tools: ${tools.join(", ")}; refresh token ${tokens?.refresh_token ? "yes" : "no"}`);

// ───────────────────────────── 3. use the wallet through the hosted server
console.log(`\n[3] USE IT: "check my wallet", then a payment within the limit and one over it`);
const textOf = (r: any) => r.content?.[0]?.text ?? "";
const status = textOf(await client.callTool({ name: "wallet_status", arguments: {} }));
const small = textOf(await client.callTool({ name: "wallet_send", arguments: { token: "USDC", to: owner.address, amount: "1", reason: "refund 1 USDC to the owner" } }));
const big = textOf(await client.callTool({ name: "wallet_send", arguments: { token: "USDC", to: owner.address, amount: "50", reason: "move 50 USDC to the owner" } }));
console.log(`   status: ${status.split("\n").filter((l: string) => /"agent"|USDC/.test(l)).join(" ").replace(/\s+/g, " ").slice(0, 140)}`);
console.log(`   1 USDC: ${small.split("\n")[0]}   50 USDC: ${big.split("\n")[0]}`);
record("Hosted wallet use", status.includes('"active": true') && small.startsWith("status: confirmed") && /status: (blocked|rejected)/.test(big),
  `status ok; 1 USDC ${small.split("\n")[0].replace("status: ", "")}; 50 USDC ${big.split("\n")[0].replace("status: ", "")}`);

// ───────────────────────────── 4. a code works once
console.log(`\n[4] CODE REPLAY: the same authorization code again`);
const replay = await fetch(`${RELAY}/oauth/token`, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: (clientInfo as any).client_id, redirect_uri: REDIRECT }),
});
record("Code used once", replay.status === 400 && (await replay.json()).error === "invalid_grant", `HTTP ${replay.status}`);

// ───────────────────────────── 5. the owner disconnects
console.log(`\n[5] DISCONNECT: the owner cuts the assistant off in the web app`);
const { connections } = await j<any>(`/v1/accounts/${account}/connections`);
const conn = connections[0];
const sig2 = await owner.signMessage({ message: `Killswitch: disconnect ${conn.client} (${conn.id}) from wallet ${account}` });
await j(`/v1/accounts/${account}/connections/${conn.id}/revoke`, { method: "POST", body: JSON.stringify({ signature: sig2 }) });
const after = await fetch(`${RELAY}/mcp`, {
  method: "POST",
  headers: { authorization: `Bearer ${tokens!.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
});
const refresh = await fetch(`${RELAY}/oauth/token`, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens!.refresh_token!, client_id: (clientInfo as any).client_id }),
});
const left = (await j<any>(`/v1/accounts/${account}/connections`)).connections.length;
record("Disconnect", after.status === 401 && refresh.status === 400 && left === 0, `tools call HTTP ${after.status}; refresh HTTP ${refresh.status}; connections left ${left}`);
await client.close().catch(() => {});

console.log(`\nSUMMARY`);
for (const x of results) console.log(`  ${x.pass ? "PASS" : "FAIL"}  ${x.test.padEnd(20)} ${x.got}`);
process.exit(results.every((x) => x.pass) ? 0 : 1);
