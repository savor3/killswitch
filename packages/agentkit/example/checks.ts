// The Killswitch action provider inside AgentKit, checked without a model: the actions AgentKit gets, and what
// they do on a real wallet. Needs an agent's settings (scripts/make-test-agent.ts writes them) and KS_OWNER_KEY.
//   1. AgentKit lists the four Killswitch actions       3. over the cap: blocked, nothing moves
//   2. status, and a payment within the cap goes through  4. the owner pauses the agent: the next payment is blocked
import { AgentKit } from "@coinbase/agentkit";
import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { killswitchActionProvider, killswitchConfigFromEnv, killswitchWalletProvider } from "../src/index.js";

const cfg = killswitchConfigFromEnv();
const ownerKey = process.env.KS_OWNER_KEY as Hex | undefined;
if (!ownerKey) throw new Error("KS_OWNER_KEY is required (to pause the agent)");
const owner = privateKeyToAccount(ownerKey);

const agentkit = await AgentKit.from({ walletProvider: await killswitchWalletProvider(cfg), actionProviders: [killswitchActionProvider(cfg)] });
const actions = Object.fromEntries(agentkit.getActions().map((a) => [a.name, a]));
const results: { test: string; pass: boolean; got: string }[] = [];
const record = (test: string, pass: boolean, got: string) => {
  results.push({ test, pass, got });
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const first = (s: string) => s.split("\n")[0];

console.log(`[1] ACTIONS AgentKit sees`);
const names = Object.keys(actions);
record("Actions", ["wallet_status", "wallet_send", "wallet_swap", "wallet_pay_x402"].every((n) => names.some((x) => x.endsWith(n))), names.join(", "));
const act = (n: string) => actions[Object.keys(actions).find((x) => x.endsWith(n))!];

console.log(`\n[2] STATUS and a payment within the cap (1 USDC back to the owner)`);
const status = await act("wallet_status").invoke({});
const paid = await act("wallet_send").invoke({ token: "USDC", to: owner.address, amount: "1", reason: "refund 1 USDC to the wallet owner" });
console.log(`   ${status.replace(/\s+/g, " ").slice(0, 160)}…\n   send 1: ${first(paid)}`);
record("Status + pay", status.includes('"active": true') && paid.startsWith("status: confirmed"), `active; 1 USDC ${first(paid).replace("status: ", "")}`);

console.log(`\n[3] OVER THE CAP: 50 USDC`);
const big = await act("wallet_send").invoke({ token: "USDC", to: owner.address, amount: "50", reason: "move 50 USDC to the owner" });
console.log(`   ${big.split("\n").slice(0, 4).join(" | ")}`);
record("Over the cap", /status: (blocked|rejected)/.test(big), first(big));

console.log(`\n[4] PAUSED: the owner pauses the agent, then it tries 1 USDC`);
const { rpc, chainId } = await (await fetch(`${cfg.relayUrl}/v1/config`)).json();
const chain = { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc) });
const hash = await createWalletClient({ account: owner, chain, transport: http(rpc) }).writeContract({
  address: cfg.account as Address,
  abi: [{ type: "function", name: "pause", inputs: [{ name: "agentId", type: "bytes32" }], outputs: [], stateMutability: "nonpayable" }],
  functionName: "pause",
  args: [cfg.agentId],
});
await pub.waitForTransactionReceipt({ hash });
const afterPause = await act("wallet_send").invoke({ token: "USDC", to: owner.address, amount: "1", reason: "refund 1 USDC" });
console.log(`   ${afterPause.split("\n").slice(0, 3).join(" | ")}`);
record("Paused agent", /status: (blocked|rejected)/.test(afterPause) && /paused/i.test(afterPause), first(afterPause));

console.log(`\nSUMMARY`);
for (const x of results) console.log(`  ${x.pass ? "PASS" : "FAIL"}  ${x.test.padEnd(14)} ${x.got}`);
process.exit(results.every((x) => x.pass) ? 0 : 1);
