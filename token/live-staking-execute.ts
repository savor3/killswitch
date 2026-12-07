// Carry out the slashing case token/live-staking.ts left open, once its window has passed: anyone may; the victim is
// repaid first (up to the loss in the case), the rest goes to the treasury, and the guardian drops below the bond.
//   KS_DEPLOYER_KEY=0x… npx tsx token/live-staking-execute.ts
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, formatUnits, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const rpc = "https://sepolia.base.org";
const chain = { id: 84532, name: "base-sepolia", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc) });
const d = JSON.parse(readFileSync("token/staking-testnet.json", "utf8")) as Record<string, any>;
const me = privateKeyToAccount(process.env.KS_DEPLOYER_KEY as Hex);
const art = (n: string) => JSON.parse(readFileSync(`token/out/${n}.sol/${n}.json`, "utf8")).abi as any[];
const ERC20 = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const;
const K = (v: bigint) => `${Number(formatUnits(v, 18)).toLocaleString("en-US")} KILL`;
const bal = (a: Address) => pub.readContract({ address: d.kill, abi: ERC20, functionName: "balanceOf", args: [a] });

const wait = d.executableAt * 1000 - Date.now();
if (wait > 0) {
  console.log(`window still open for ${Math.ceil(wait / 1000)} s; waiting`);
  await new Promise((r) => setTimeout(r, wait + 15_000));
}
const [v0, t0, b0] = await Promise.all([bal(d.bob), bal(d.owner), pub.readContract({ address: d.registry, abi: art("GuardianRegistry"), functionName: "bondOf", args: [d.guardian] }) as Promise<bigint>]);
const hash = await createWalletClient({ account: me, chain, transport: http(rpc) }).writeContract({ address: d.slasher, abi: art("MultisigSlasher"), functionName: "execute", args: [BigInt(d.pendingCase)] });
const r = await pub.waitForTransactionReceipt({ hash });
const [v1, t1, b1, active] = await Promise.all([
  bal(d.bob), bal(d.owner),
  pub.readContract({ address: d.registry, abi: art("GuardianRegistry"), functionName: "bondOf", args: [d.guardian] }) as Promise<bigint>,
  pub.readContract({ address: d.registry, abi: art("GuardianRegistry"), functionName: "isActive", args: [d.guardian] }) as Promise<boolean>,
]);
console.log(`executed: ${r.status} · tx ${hash}`);
console.log(`  victim +${K(v1 - v0)} · treasury +${K(t1 - t0)} · guardian bond ${K(b0)} → ${K(b1)} · active ${active}`);
const pass = r.status === "success" && v1 - v0 === 20_000n * 10n ** 18n && t1 - t0 === 30_000n * 10n ** 18n && b1 === b0 / 2n && !active;
console.log(`${pass ? "PASS" : "FAIL"}  case carried out after the window: victim repaid first, rest to treasury, guardian no longer active`);
process.exit(pass ? 0 : 1);
