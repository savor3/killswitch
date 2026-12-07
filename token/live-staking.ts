// Staking, guardian bonds and slashing, live on Base Sepolia with the test $KILL token. Deploys KillStaking,
// GuardianRegistry and MultisigSlasher (owner = the deployer, standing in for the team multisig), with short testnet
// delays (unstake 2 min, bond withdraw 2 min, case window 1 hour), then:
//   1. two holders stake 1,000 and 3,000; rewards are shared 1:3; a holder claims, asks to leave, waits, withdraws
//   2. the Killswitch guardian is approved and bonds 100,000 KILL: it becomes active
//   3. a case against it: can't be carried out before the window; the guardian answers; it can't leave with its bond
//      while the case is open; the team drops the case: nothing taken
//   4. a second case is opened to be carried out after the 1-hour window (token/live-staking-execute.ts)
//   KS_DEPLOYER_KEY=0x… KS_GUARDIAN_KEY=0x… npx tsx token/live-staking.ts
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, formatUnits, http, parseEther, parseUnits, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const rpc = "https://sepolia.base.org";
const chain = { id: 84532, name: "base-sepolia", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc), pollingInterval: 1000 });
const KILL = (JSON.parse(readFileSync("token/kill-testnet.json", "utf8")) as { home: Address }).home;
const owner = privateKeyToAccount(process.env.KS_DEPLOYER_KEY as Hex);
const guardianAcc = privateKeyToAccount(process.env.KS_GUARDIAN_KEY as Hex);
const art = (n: string) => JSON.parse(readFileSync(`token/out/${n}.sol/${n}.json`, "utf8")) as { abi: any[]; bytecode: { object: Hex } };
const A = { Staking: art("KillStaking"), Registry: art("GuardianRegistry"), Slasher: art("MultisigSlasher") };
const ERC20 = [
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;
const K = (v: bigint) => `${Number(formatUnits(v, 18)).toLocaleString("en-US", { maximumFractionDigits: 2 })} KILL`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const wallet = (acc: ReturnType<typeof privateKeyToAccount>) => createWalletClient({ account: acc, chain, transport: http(rpc) });
async function tx(acc: ReturnType<typeof privateKeyToAccount>, address: Address, abi: any, functionName: string, args: unknown[] = [], value = 0n) {
  const hash = await wallet(acc).writeContract({ address, abi, functionName, args, value } as any);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted (${hash})`);
  return hash;
}
async function reverts(acc: ReturnType<typeof privateKeyToAccount>, address: Address, abi: any, functionName: string, args: unknown[] = []) {
  try {
    await pub.simulateContract({ address, abi, functionName, args, account: acc } as any);
    return "did NOT revert";
  } catch (e: any) {
    return (e.shortMessage ?? e.message).split("\n").find((l: string) => /reverted|Error/.test(l)) ?? "reverted";
  }
}
async function deploy(name: keyof typeof A, args: unknown[]) {
  const hash = await wallet(owner).deployContract({ abi: A[name].abi, bytecode: A[name].bytecode.object, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (!r.contractAddress) throw new Error(`${name} deploy failed`);
  return r.contractAddress;
}
const read = (address: Address, abi: any, functionName: string, args: unknown[] = []) => pub.readContract({ address, abi, functionName, args } as any) as Promise<any>;

const results: [string, boolean, string][] = [];
const record = (t: string, pass: boolean, got: string) => {
  results.push([t, pass, got]);
  console.log(`   ${pass ? "PASS" : "FAIL"}  ${got}`);
};

// ------------------------------------------------------------------ deploy
console.log(`Deploying on Base Sepolia · $KILL ${KILL} · owner (team multisig stand-in) ${owner.address}`);
const staking = await deploy("Staking", [KILL, KILL, owner.address]);
const registry = await deploy("Registry", [KILL, parseEther("100000"), owner.address]);
const slasher = await deploy("Slasher", [registry, owner.address, owner.address]);
await tx(owner, registry, A.Registry.abi, "setSlasher", [slasher]);
await tx(owner, staking, A.Staking.abi, "setUnstakeDelay", [120n]);
await tx(owner, registry, A.Registry.abi, "setSettings", [parseEther("100000"), false, 120n]);
await tx(owner, slasher, A.Slasher.abi, "setSettings", [3600n, 5000n, owner.address]);
console.log(`  KillStaking      ${staking}\n  GuardianRegistry ${registry}\n  MultisigSlasher  ${slasher}`);
writeFileSync("token/staking-testnet.json", JSON.stringify({ kill: KILL, staking, registry, slasher, owner: owner.address, guardian: guardianAcc.address, deployedAt: new Date().toISOString() }, null, 2));

// two holders with KILL and a little gas
const alice = privateKeyToAccount(generatePrivateKey());
const bob = privateKeyToAccount(generatePrivateKey());
for (const [who, amt] of [[alice, "1000"], [bob, "3000"]] as const) {
  await tx(owner, KILL, ERC20, "transfer", [who.address, parseEther(amt)]);
  const h = await wallet(owner).sendTransaction({ to: who.address, value: parseEther("0.0003") });
  await pub.waitForTransactionReceipt({ hash: h });
  await tx(who, KILL, ERC20, "approve", [staking, parseEther(amt)]);
}
await tx(owner, KILL, ERC20, "approve", [staking, parseEther("1000000")]);

// ------------------------------------------------------------------ 1. staking
console.log(`\n[1] STAKING: alice stakes 1,000, bob 3,000; the team adds 4,000 KILL of rewards over 10 minutes`);
await tx(alice, staking, A.Staking.abi, "stake", [parseEther("1000")]);
await tx(bob, staking, A.Staking.abi, "stake", [parseEther("3000")]);
await tx(owner, staking, A.Staking.abi, "addRewards", [parseEther("4000"), 600n]);
await sleep(150_000);
const [ea, eb] = await Promise.all([read(staking, A.Staking.abi, "earned", [alice.address]), read(staking, A.Staking.abi, "earned", [bob.address])]);
console.log(`   after ~2.5 min: alice earned ${K(ea)}, bob ${K(eb)} (ratio ${(Number(eb) / Number(ea)).toFixed(2)})`);
record("Rewards shared by stake", Math.abs(Number(eb) / Number(ea) - 3) < 0.05 && ea > 0n, `bob/alice = ${(Number(eb) / Number(ea)).toFixed(2)} (expected 3)`);
const before: bigint = await read(KILL, ERC20, "balanceOf", [alice.address]);
await tx(alice, staking, A.Staking.abi, "claim");
await tx(alice, staking, A.Staking.abi, "requestUnstake", [parseEther("1000")]);
const early = await reverts(alice, staking, A.Staking.abi, "withdraw");
console.log(`   alice claims, asks to leave; withdrawing right away: ${early}`);
await sleep(125_000);
await tx(alice, staking, A.Staking.abi, "withdraw");
const after: bigint = await read(KILL, ERC20, "balanceOf", [alice.address]);
record("Claim + leave after delay", /reverted|NotReady/.test(early) && after - before > parseEther("1000"), `alice got back her 1,000 + ${K(after - before - parseEther("1000"))} rewards`);

// ------------------------------------------------------------------ 2. guardian bond
console.log(`\n[2] GUARDIAN BOND: the Killswitch guardian ${guardianAcc.address} is approved and bonds 100,000 KILL`);
await tx(owner, KILL, ERC20, "transfer", [guardianAcc.address, parseEther("100000")]);
await tx(owner, registry, A.Registry.abi, "setApproved", [guardianAcc.address, true]);
await tx(guardianAcc, KILL, ERC20, "approve", [registry, parseEther("100000")]);
await tx(guardianAcc, registry, A.Registry.abi, "bond", [guardianAcc.address, parseEther("100000")]);
const active = await read(registry, A.Registry.abi, "isActive", [guardianAcc.address]);
record("Bonded guardian active", active === true, `isActive ${active}; bond ${K(await read(registry, A.Registry.abi, "bondOf", [guardianAcc.address]))}`);

// ------------------------------------------------------------------ 3. a case, answered and dropped
console.log(`\n[3] A CASE: 10% of the bond, victim bob, loss 5,000`);
await tx(owner, slasher, A.Slasher.abi, "propose", [guardianAcc.address, 1000, bob.address, parseEther("5000"), "ipfs://testnet-evidence-1"]);
const tooEarly = await reverts(owner, slasher, A.Slasher.abi, "execute", [0n]);
await tx(guardianAcc, slasher, A.Slasher.abi, "answer", [0n, "ipfs://my-side-of-the-story"]);
await tx(guardianAcc, registry, A.Registry.abi, "requestExit");
await sleep(125_000);
const underCase = await reverts(guardianAcc, registry, A.Registry.abi, "withdraw");
console.log(`   carry it out at once: ${tooEarly}\n   guardian answered, asked to leave; withdrawing its bond after the delay: ${underCase}`);
record("Window + can't run", /TooEarly|reverted/.test(tooEarly) && /UnderCase|reverted/.test(underCase), "both refused");
await tx(owner, slasher, A.Slasher.abi, "drop", [0n, "testnet: the guardian's answer is accepted"]);
await tx(guardianAcc, registry, A.Registry.abi, "withdraw");
const back = await read(KILL, ERC20, "balanceOf", [guardianAcc.address]);
record("Dropped case takes nothing", back === parseEther("100000"), `guardian withdrew ${K(back)}`);

// ------------------------------------------------------------------ 4. a case to carry out after the window
console.log(`\n[4] A CASE TO CARRY OUT: the guardian bonds again; 50% case, victim bob, loss 20,000; executable in 1 hour`);
await tx(guardianAcc, KILL, ERC20, "approve", [registry, parseEther("100000")]);
await tx(guardianAcc, registry, A.Registry.abi, "bond", [guardianAcc.address, parseEther("100000")]);
await tx(owner, slasher, A.Slasher.abi, "propose", [guardianAcc.address, 5000, bob.address, parseEther("20000"), "ipfs://testnet-evidence-2"]);
const c = await read(slasher, A.Slasher.abi, "cases", [1n]);
const executableAt = Number(c[2]);
writeFileSync("token/staking-testnet.json", JSON.stringify({ kill: KILL, staking, registry, slasher, owner: owner.address, guardian: guardianAcc.address, bob: bob.address, pendingCase: 1, executableAt, deployedAt: new Date().toISOString() }, null, 2));
console.log(`   case 1 executable at ${new Date(executableAt * 1000).toISOString()}`);

console.log(`\nSUMMARY`);
for (const [t, p, g] of results) console.log(`  ${p ? "PASS" : "FAIL"}  ${t.padEnd(26)} ${g}`);
process.exit(results.every((r) => r[1]) ? 0 : 1);
