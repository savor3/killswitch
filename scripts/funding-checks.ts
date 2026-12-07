// Funding from a Coinbase Base Account, end to end on a live network with Coinbase's real contracts: a real Coinbase
// smart wallet (made through Coinbase's factory, with the SpendPermissionManager as an owner, as a Base Account has)
// holds the money and grants a Killswitch wallet a spend permission; an agent pays through the relay.
//   1. the relay takes the permission; the agent's status shows what it can draw on
//   2. a payment with the Killswitch wallet empty: the guardian pulls exactly what it needs, the payment goes through
//   3. a second payment: pulled again, within Coinbase's allowance
//   4. the Coinbase allowance is used up: blocked, nothing moves
//   5. the owner stops funding: blocked, nothing moves
//   6. wallets from the previous factory are still listed and readable
// Needs a relay with funding (KS_RELAY), the deployment (KS_DEPLOYMENT) and a funder for gas (KS_FUNDER_KEY).
// Optional KS_OLD_OWNER: an owner with a wallet on the previous factory, to check it is still listed.
import { createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, http, keccak256, parseEther, parseUnits, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { KillswitchAccountAbi, KillswitchFactoryAbi, MockERC20Abi } from "../shared/abi.js";
import type { Deployment } from "../shared/protocol.js";
import { SPEND_PERMISSION_MANAGER, SpendPermissionManagerAbi, permissionToWire, type SpendPermission } from "../shared/spendPermission.js";
import { createKillswitchAgent } from "../packages/sdk/index.js";
import { walletActions } from "../packages/sdk/actions.js";

const RELAY = (process.env.KS_RELAY ?? "http://localhost:8787").replace(/\/$/, "");
const dep: Deployment = JSON.parse(readFileSync(process.env.KS_DEPLOYMENT ?? "deployments/current.json", "utf8"));
const rpc = process.env.KS_RPC ?? dep.rpc;
const chain = { id: dep.chainId, name: `chain-${dep.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 500 });
const USDC = dep.tokens.USDC;
const u = (v: string) => parseUnits(v, USDC.decimals);
const usd = (v: bigint) => `${Number(v) / 10 ** USDC.decimals} USDC`;
// Coinbase's smart wallet factory (the account behind a Base Account), same address on Base and Base Sepolia
const CB_FACTORY: Address = "0x0BA5ED0c6AA8c49038F819E587E2633c4A9F428a";
const CbFactoryAbi = [
  { type: "function", name: "createAccount", stateMutability: "payable", inputs: [{ name: "owners", type: "bytes[]" }, { name: "nonce", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "getAddress", stateMutability: "view", inputs: [{ name: "owners", type: "bytes[]" }, { name: "nonce", type: "uint256" }], outputs: [{ type: "address" }] },
] as const;
const CbWalletAbi = [
  { type: "function", name: "execute", stateMutability: "payable", inputs: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }], outputs: [] },
] as const;

const results: { test: string; pass: boolean; got: string }[] = [];
const record = (test: string, pass: boolean, got: string) => {
  results.push({ test, pass, got });
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const bal = (a: Address) => pub.readContract({ address: USDC.address, abi: MockERC20Abi, functionName: "balanceOf", args: [a] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ setup
const owner = privateKeyToAccount(generatePrivateKey());
const ownerWallet = createWalletClient({ account: owner, chain, transport: http(rpc) });
const tx = async (address: Address, abi: any, functionName: string, args: unknown[], value = 0n) => {
  const hash = await ownerWallet.writeContract({ address, abi, functionName, args, value } as any);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${functionName} reverted`);
  return hash;
};
const cfg = await (await fetch(`${RELAY}/v1/config`)).json();
console.log(`Funding checks · chain ${dep.chainId} · relay ${RELAY} · factory ${dep.factory}`);
const funder = createWalletClient({ account: privateKeyToAccount(process.env.KS_FUNDER_KEY as Hex), chain, transport: http(rpc) });
await pub.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: owner.address, value: parseEther("0.0015") }) });

// a real Coinbase smart wallet, owned by the test owner and by Coinbase's SpendPermissionManager (as a Base Account is)
const owners = [encodeAbiParameters([{ type: "address" }], [owner.address]), encodeAbiParameters([{ type: "address" }], [SPEND_PERMISSION_MANAGER])];
const nonce = BigInt(Date.now());
const baseAccount = await pub.readContract({ address: CB_FACTORY, abi: CbFactoryAbi, functionName: "getAddress", args: [owners, nonce] });
await tx(CB_FACTORY, CbFactoryAbi, "createAccount", [owners, nonce]);
await tx(USDC.address, MockERC20Abi, "mint", [baseAccount, u("100")]);

// the Killswitch wallet (new factory) with an agent that may pay 5 USDC a day, co-sign above 2
await tx(dep.factory, KillswitchFactoryAbi, "createAccount", [cfg.guardian, keccak256(toHex(`funding-${Date.now()}`))]);
const list = await pub.readContract({ address: dep.factory, abi: KillswitchFactoryAbi, functionName: "accountsOf", args: [owner.address] });
const account = list[list.length - 1];
const sessionKey = generatePrivateKey();
const agentId = keccak256(toHex(`funding-agent-${Date.now()}`));
await tx(account, KillswitchAccountAbi, "grant", [agentId, "Funding test agent", privateKeyToAccount(sessionKey).address, Math.floor(Date.now() / 1000) + 86400,
  [{ target: USDC.address, selector: "0xa9059cbb" }], [{ token: USDC.address, maxPerPeriod: u("5"), cosignAbove: u("2"), period: 86400 }]]);

// both sides agree: the owner names the Base Account, the Base Account grants the wallet 3 USDC a day
await tx(account, KillswitchAccountAbi, "setFundingSource", [USDC.address, baseAccount]);
const now = Math.floor(Date.now() / 1000);
const permission: SpendPermission = {
  account: baseAccount, spender: account, token: USDC.address, allowance: u("3"), period: 86400,
  start: now - 60, end: now + 30 * 86400, salt: BigInt(now), extraData: "0x",
};
await tx(baseAccount, CbWalletAbi, "execute", [SPEND_PERMISSION_MANAGER, 0n, encodeFunctionData({ abi: SpendPermissionManagerAbi, functionName: "approve", args: [permission] })]);
console.log(`Base Account ${baseAccount} (Coinbase smart wallet) · 100 USDC · grants 3 USDC/day to Killswitch wallet ${account}`);
await sleep(2000);

const agent = createKillswitchAgent({ relayUrl: RELAY, account, agentId, sessionKey });
const run = walletActions(agent);

// ------------------------------------------------------------------ 1. the relay takes the permission
console.log(`\n[1] THE RELAY TAKES THE PERMISSION; THE AGENT SEES WHAT IT CAN DRAW ON`);
const reg = await (await fetch(`${RELAY}/v1/accounts/${account}/funding`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ permission: permissionToWire(permission) }),
})).json();
const status = JSON.parse(await run.status());
console.log(`   funding: ${JSON.stringify(reg.funding ?? reg)}\n   agent status: balances ${JSON.stringify(status.balances)} · ${status.alsoAvailable?.join("; ")}`);
record("Registered", reg.funding?.[0]?.active === true && reg.funding[0].leftThisPeriod === "3 USDC" && /3 USDC more/.test(status.alsoAvailable?.[0] ?? ""),
  `active; ${reg.funding?.[0]?.leftThisPeriod} left; agent sees "${status.alsoAvailable?.[0]}"`);

// ------------------------------------------------------------------ 2. pay with an empty wallet
console.log(`\n[2] PAY 1 USDC WITH THE KILLSWITCH WALLET EMPTY`);
let [k0, b0, o0] = await Promise.all([bal(account), bal(baseAccount), bal(owner.address)]);
let r = await agent.transfer("USDC", owner.address, "1", "refund 1 USDC to the owner");
let [k1, b1, o1] = await Promise.all([bal(account), bal(baseAccount), bal(owner.address)]);
console.log(`   ${r.status} · ${r.reasons.join(" | ")}\n   Killswitch wallet ${usd(k0)} → ${usd(k1)} · Base Account ${usd(b0)} → ${usd(b1)} · owner +${usd(o1 - o0)}`);
record("Pay from empty wallet", r.status === "confirmed" && b0 - b1 === u("1") && o1 - o0 === u("1") && k1 === 0n, `${r.status}; pulled ${usd(b0 - b1)}; wallet left at ${usd(k1)}`);

// ------------------------------------------------------------------ 3. again, within the allowance
console.log(`\n[3] PAY 2 USDC (Coinbase allowance: 2 of 3 left)`);
[k0, b0] = await Promise.all([bal(account), bal(baseAccount)]);
r = await agent.transfer("USDC", owner.address, "2", "refund 2 USDC to the owner");
[k1, b1] = await Promise.all([bal(account), bal(baseAccount)]);
console.log(`   ${r.status} · ${r.reasons.join(" | ")}`);
record("Second payment", r.status === "confirmed" && b0 - b1 === u("2") && k1 === 0n, `${r.status}; pulled ${usd(b0 - b1)}`);

// ------------------------------------------------------------------ 4. Coinbase's allowance used up
console.log(`\n[4] PAY 1 MORE: the Base Account's 3 USDC for today is used up (the agent's own cap, 5, is not)`);
[k0, b0, o0] = await Promise.all([bal(account), bal(baseAccount), bal(owner.address)]);
r = await agent.transfer("USDC", owner.address, "1", "refund 1 USDC");
[k1, b1, o1] = await Promise.all([bal(account), bal(baseAccount), bal(owner.address)]);
console.log(`   ${r.status} · ${r.reasons.join(" | ")}`);
record("Allowance used up", r.status !== "confirmed" && b1 === b0 && o1 === o0 && /Coinbase spend permission/.test(r.reasons.join(" ")), `${r.status}; nothing moved; "${r.reasons[0]}"`);

// ------------------------------------------------------------------ 5. the owner stops funding
console.log(`\n[5] THE OWNER STOPS FUNDING (setFundingSource to zero)`);
await tx(account, KillswitchAccountAbi, "setFundingSource", [USDC.address, "0x0000000000000000000000000000000000000000"]);
const after = await (await fetch(`${RELAY}/v1/accounts/${account}/funding`)).json();
[b0, o0] = await Promise.all([bal(baseAccount), bal(owner.address)]);
r = await agent.transfer("USDC", owner.address, "1", "refund 1 USDC");
[b1, o1] = await Promise.all([bal(baseAccount), bal(owner.address)]);
console.log(`   funding now: ${JSON.stringify(after.funding)}\n   ${r.status} · ${r.reasons.join(" | ")}`);
record("Owner stopped funding", r.status !== "confirmed" && b1 === b0 && o1 === o0 && after.funding?.[0]?.active === false, `${r.status}; nothing moved; source inactive`);

// ------------------------------------------------------------------ 6. older wallets
if (process.env.KS_OLD_OWNER) {
  console.log(`\n[6] A WALLET FROM THE PREVIOUS FACTORY`);
  const { accounts } = await (await fetch(`${RELAY}/v1/accounts?owner=${process.env.KS_OLD_OWNER}`)).json();
  const old = accounts[0] as Address | undefined;
  const view = old ? await (await fetch(`${RELAY}/v1/accounts/${old}`)).json() : null;
  const f = old ? await (await fetch(`${RELAY}/v1/accounts/${old}/funding`)).json() : null;
  console.log(`   ${accounts.length} wallet(s); ${old}: ${view?.agents?.length} agents, balances ${JSON.stringify(view?.balances)}; funding ${JSON.stringify(f)}`);
  record("Old wallets", !!old && Array.isArray(view?.agents) && Array.isArray(f?.funding), `${accounts.length} listed; readable; funding: none (older contract)`);
}

console.log(`\nSUMMARY`);
for (const x of results) console.log(`  ${x.pass ? "PASS" : "FAIL"}  ${x.test.padEnd(22)} ${x.got}`);
process.exit(results.every((x) => x.pass) ? 0 : 1);
