// Funding from a MetaMask account, end to end on a live network with MetaMask's real Delegation Framework: a real
// MetaMask smart account (HybridDeleGator, deployed through MetaMask's factory) holds the money and signs a delegation
// to a Killswitch wallet with MetaMask's ERC-20 periodic caveat (what an "ERC-20 periodic" Advanced Permission is);
// an agent pays through the relay.
//   1. the relay takes the permission context; the agent's status shows what it can draw on
//   2. a payment with the Killswitch wallet empty: the guardian pulls exactly what it needs from MetaMask, it goes through
//   3. a second payment: pulled again, within MetaMask's limit
//   4. MetaMask's limit for the period is used up: blocked, nothing moves
//   5. the owner stops funding: blocked, nothing moves
// Needs a relay with MetaMask funding (KS_RELAY), the deployment (KS_DEPLOYMENT) and a funder for gas (KS_FUNDER_KEY).
import { createPublicClient, createWalletClient, http, keccak256, parseEther, parseUnits, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { Implementation, createDelegation, getSmartAccountsEnvironment, toMetaMaskSmartAccount } from "@metamask/smart-accounts-kit";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { KillswitchAccountAbi, KillswitchFactoryAbi, MockERC20Abi } from "../shared/abi.js";
import type { Deployment } from "../shared/protocol.js";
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
const env = getSmartAccountsEnvironment(dep.chainId);

const results: { test: string; pass: boolean; got: string }[] = [];
const record = (test: string, pass: boolean, got: string) => {
  results.push({ test, pass, got });
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};
const bal = (a: Address) => pub.readContract({ address: USDC.address, abi: MockERC20Abi, functionName: "balanceOf", args: [a] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ setup
const owner = privateKeyToAccount(generatePrivateKey()); // the Killswitch wallet's owner and the MetaMask account's key
const ownerWallet = createWalletClient({ account: owner, chain, transport: http(rpc) });
const tx = async (address: Address, abi: any, functionName: string, args: unknown[]) => {
  const hash = await ownerWallet.writeContract({ address, abi, functionName, args } as any);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${functionName} reverted`);
};
const cfg = await (await fetch(`${RELAY}/v1/config`)).json();
console.log(`MetaMask funding checks · chain ${dep.chainId} · relay ${RELAY} · factory ${dep.factory} · DelegationManager ${env.DelegationManager}`);
const funder = createWalletClient({ account: privateKeyToAccount(process.env.KS_FUNDER_KEY as Hex), chain, transport: http(rpc) });
await pub.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: owner.address, value: parseEther("0.0015") }) });

// a real MetaMask smart account, through MetaMask's own factory
const mm = await toMetaMaskSmartAccount({
  client: pub as any, implementation: Implementation.Hybrid, deployParams: [owner.address, [], [], []],
  deploySalt: toHex(BigInt(Date.now()), { size: 32 }), signer: { account: owner },
});
const { factory, factoryData } = await mm.getFactoryArgs();
const dh = await ownerWallet.sendTransaction({ to: factory!, data: factoryData! });
if ((await pub.waitForTransactionReceipt({ hash: dh })).status !== "success") throw new Error("MetaMask smart account deploy failed");
await tx(USDC.address, MockERC20Abi, "mint", [mm.address, u("100")]);

// the Killswitch wallet (current factory) with an agent that may pay 5 USDC a day, co-sign above 2
await tx(dep.factory, KillswitchFactoryAbi, "createAccount", [cfg.guardian, keccak256(toHex(`mm-funding-${Date.now()}`))]);
const list = await pub.readContract({ address: dep.factory, abi: KillswitchFactoryAbi, functionName: "accountsOf", args: [owner.address] });
const account = list[list.length - 1];
const sessionKey = generatePrivateKey();
const agentId = keccak256(toHex(`mm-agent-${Date.now()}`));
await tx(account, KillswitchAccountAbi, "grant", [agentId, "MetaMask funding test", privateKeyToAccount(sessionKey).address, Math.floor(Date.now() / 1000) + 86400,
  [{ target: USDC.address, selector: "0xa9059cbb" }], [{ token: USDC.address, maxPerPeriod: u("5"), cosignAbove: u("2"), period: 86400 }]]);

// both sides agree: the owner names the MetaMask account; it delegates 3 USDC a day to the wallet (signed by MetaMask's account)
await tx(account, KillswitchAccountAbi, "setFundingSource", [USDC.address, mm.address]);
const now = Math.floor(Date.now() / 1000);
const delegation = createDelegation({
  environment: env, from: mm.address, to: account,
  scope: { type: "erc20PeriodTransfer", tokenAddress: USDC.address, periodAmount: u("3"), periodDuration: 86400, startDate: now - 60 } as any,
});
const signature = await mm.signDelegation({ delegation });
const context = encodeDelegations([{ ...delegation, signature }]);
console.log(`MetaMask smart account ${mm.address} · 100 USDC · delegates 3 USDC/day to Killswitch wallet ${account}`);
await sleep(2000);

const agent = createKillswitchAgent({ relayUrl: RELAY, account, agentId, sessionKey });
const run = walletActions(agent);

// ------------------------------------------------------------------ 1
console.log(`\n[1] THE RELAY TAKES THE PERMISSION; THE AGENT SEES WHAT IT CAN DRAW ON`);
const reg = await (await fetch(`${RELAY}/v1/accounts/${account}/funding`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "metamask", context, delegationManager: env.DelegationManager }),
})).json();
const status = JSON.parse(await run.status());
console.log(`   funding: ${JSON.stringify(reg.funding ?? reg)}\n   agent: balances ${JSON.stringify(status.balances)} · ${status.alsoAvailable?.join("; ")}`);
record("Registered", reg.funding?.[0]?.kind === "metamask" && reg.funding[0].active === true && reg.funding[0].leftThisPeriod === "3 USDC" && /3 USDC more from the owner's MetaMask/.test(status.alsoAvailable?.[0] ?? ""),
  `${reg.funding?.[0]?.kind}; ${reg.funding?.[0]?.leftThisPeriod} left; agent sees "${status.alsoAvailable?.[0]}"`);

// ------------------------------------------------------------------ 2
console.log(`\n[2] PAY 1 USDC WITH THE KILLSWITCH WALLET EMPTY`);
let [k0, m0, o0] = await Promise.all([bal(account), bal(mm.address), bal(owner.address)]);
let r = await agent.transfer("USDC", owner.address, "1", "refund 1 USDC to the owner");
let [k1, m1, o1] = await Promise.all([bal(account), bal(mm.address), bal(owner.address)]);
console.log(`   ${r.status} · ${r.reasons.join(" | ")}\n   Killswitch wallet ${usd(k0)} → ${usd(k1)} · MetaMask ${usd(m0)} → ${usd(m1)} · owner +${usd(o1 - o0)}`);
record("Pay from empty wallet", r.status === "confirmed" && m0 - m1 === u("1") && o1 - o0 === u("1") && k1 === 0n, `${r.status}; pulled ${usd(m0 - m1)} from MetaMask; wallet left at ${usd(k1)}`);

// ------------------------------------------------------------------ 3
console.log(`\n[3] PAY 2 USDC (MetaMask limit: 2 of 3 left)`);
[m0] = await Promise.all([bal(mm.address)]);
r = await agent.transfer("USDC", owner.address, "2", "refund 2 USDC to the owner");
[k1, m1] = await Promise.all([bal(account), bal(mm.address)]);
console.log(`   ${r.status} · ${r.reasons.join(" | ")}`);
record("Second payment", r.status === "confirmed" && m0 - m1 === u("2") && k1 === 0n, `${r.status}; pulled ${usd(m0 - m1)}`);

// ------------------------------------------------------------------ 4
console.log(`\n[4] PAY 1 MORE: MetaMask's 3 USDC for today is used up (the agent's own cap, 5, is not)`);
[m0, o0] = await Promise.all([bal(mm.address), bal(owner.address)]);
r = await agent.transfer("USDC", owner.address, "1", "refund 1 USDC");
[m1, o1] = await Promise.all([bal(mm.address), bal(owner.address)]);
console.log(`   ${r.status} · ${r.reasons.join(" | ")}`);
record("MetaMask limit used up", r.status !== "confirmed" && m1 === m0 && o1 === o0, `${r.status}; nothing moved; "${r.reasons[0]}"`);

// ------------------------------------------------------------------ 5
console.log(`\n[5] THE OWNER STOPS FUNDING (setFundingSource to zero)`);
await tx(account, KillswitchAccountAbi, "setFundingSource", [USDC.address, "0x0000000000000000000000000000000000000000"]);
[m0, o0] = await Promise.all([bal(mm.address), bal(owner.address)]);
r = await agent.transfer("USDC", owner.address, "1", "refund 1 USDC");
[m1, o1] = await Promise.all([bal(mm.address), bal(owner.address)]);
console.log(`   ${r.status} · ${r.reasons.join(" | ")}`);
record("Owner stopped funding", r.status !== "confirmed" && m1 === m0 && o1 === o0, `${r.status}; nothing moved`);

console.log(`\nSUMMARY`);
for (const x of results) console.log(`  ${x.pass ? "PASS" : "FAIL"}  ${x.test.padEnd(22)} ${x.got}`);
process.exit(results.every((x) => x.pass) ? 0 : 1);
