// $KILL on testnets, end to end: deploy the OFT on Base Sepolia (home: the whole supply) and Ethereum Sepolia (zero),
// connect them, set LayerZero's security explicitly (libraries, the LayerZero Labs DVN, confirmations, executor, and an
// enforced gas option), then send tokens Base -> Ethereum and back and check the total never changes.
//   KS_DEPLOYER_KEY=0x… npx tsx token/deploy-testnet.ts            deploy + configure + send both ways
//   KS_TOKEN=token/kill-testnet.json KS_DEPLOYER_KEY=0x… npx tsx token/deploy-testnet.ts      reuse a deployment, only send
// Placeholder values (team to decide for mainnet): name "Killswitch", symbol KILL, supply 1,000,000,000, owner = deployer.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  createPublicClient, createWalletClient, encodeAbiParameters, formatUnits, http, pad, parseUnits, type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const NAME = process.env.KILL_NAME ?? "Killswitch";
const SYMBOL = process.env.KILL_SYMBOL ?? "KILL";
const SUPPLY = parseUnits(process.env.KILL_SUPPLY ?? "1000000000", 18);
const OUT = "token/kill-testnet.json";

const art = JSON.parse(readFileSync("token/KillToken.artifact.json", "utf8")) as { abi: any[]; bytecode: Hex };
const lz = JSON.parse(readFileSync("token/layerzero-testnet.json", "utf8")).chains as Record<string, any>;
const HOME = lz["base-sepolia"];
const AWAY = lz["ethereum-sepolia"];
const me = privateKeyToAccount(process.env.KS_DEPLOYER_KEY as Hex);

function clients(c: any) {
  const chain = { id: c.chainId, name: `chain-${c.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [c.rpc] } } };
  return { pub: createPublicClient({ chain, transport: http(c.rpc), pollingInterval: 2000 }), wal: createWalletClient({ account: me, chain, transport: http(c.rpc) }) };
}
const H = clients(HOME);
const A = clients(AWAY);
const fmt = (v: bigint) => `${Number(formatUnits(v, 18)).toLocaleString("en-US")} ${SYMBOL}`;
const peer = (a: Address) => pad(a, { size: 32 });

const EndpointAbi = [
  {
    type: "function", name: "setConfig", stateMutability: "nonpayable",
    inputs: [{ name: "_oapp", type: "address" }, { name: "_lib", type: "address" },
      { name: "_params", type: "tuple[]", components: [{ name: "eid", type: "uint32" }, { name: "configType", type: "uint32" }, { name: "config", type: "bytes" }] }],
    outputs: [],
  },
  { type: "function", name: "setSendLibrary", stateMutability: "nonpayable", inputs: [{ name: "_oapp", type: "address" }, { name: "_eid", type: "uint32" }, { name: "_newLib", type: "address" }], outputs: [] },
  {
    type: "function", name: "setReceiveLibrary", stateMutability: "nonpayable",
    inputs: [{ name: "_oapp", type: "address" }, { name: "_eid", type: "uint32" }, { name: "_newLib", type: "address" }, { name: "_gracePeriod", type: "uint256" }], outputs: [],
  },
] as const;

async function write(cl: typeof H, address: Address, abi: any, functionName: string, args: unknown[], value = 0n) {
  const hash = await cl.wal.writeContract({ address, abi, functionName, args, value } as any);
  const r = await cl.pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted (${hash})`);
  return hash;
}

async function deploy(cl: typeof H, c: any, supplyTo: Address, supply: bigint): Promise<Address> {
  const hash = await cl.wal.deployContract({ abi: art.abi, bytecode: art.bytecode, args: [NAME, SYMBOL, c.endpoint, me.address, supplyTo, supply] });
  const r = await cl.pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success" || !r.contractAddress) throw new Error("deploy failed");
  return r.contractAddress;
}

/** ULN config: one required DVN (LayerZero Labs on this chain), confirmations; executor config for sends. */
const uln = (dvn: Address, confirmations: number) =>
  encodeAbiParameters(
    [{ type: "tuple", components: [
      { name: "confirmations", type: "uint64" }, { name: "requiredDVNCount", type: "uint8" }, { name: "optionalDVNCount", type: "uint8" },
      { name: "optionalDVNThreshold", type: "uint8" }, { name: "requiredDVNs", type: "address[]" }, { name: "optionalDVNs", type: "address[]" },
    ] }],
    [{ confirmations: BigInt(confirmations), requiredDVNCount: 1, optionalDVNCount: 0, optionalDVNThreshold: 0, requiredDVNs: [dvn], optionalDVNs: [] }],
  );
const exec = (executor: Address) =>
  encodeAbiParameters([{ type: "tuple", components: [{ name: "maxMessageSize", type: "uint32" }, { name: "executor", type: "address" }] }], [{ maxMessageSize: 10_000, executor }]);
// Type-3 options: executor lzReceive with 200,000 gas, enforced on every send (msgType 1) so a sender can't under-fund
// delivery. 80,000 was too little for the first receive on a chain (it creates the balance and the total supply there).
const LZ_RECEIVE_80K: Hex = `0x0003010011${"01"}${(200_000).toString(16).padStart(32, "0")}`;

/** Wire one side: its peer, libraries pinned, DVN + confirmations for both directions, executor, enforced gas. */
async function wire(cl: typeof H, me_: any, token: Address, other: any, otherToken: Address) {
  console.log(`  ${me_ === HOME ? "Base Sepolia" : "Ethereum Sepolia"}: peer, libraries, DVN, executor, enforced gas`);
  await write(cl, token, art.abi, "setPeer", [other.eid, peer(otherToken)]);
  await write(cl, me_.endpoint, EndpointAbi, "setSendLibrary", [token, other.eid, me_.sendUln302]);
  await write(cl, me_.endpoint, EndpointAbi, "setReceiveLibrary", [token, other.eid, me_.receiveUln302, 0n]);
  // outbound (this chain -> other): this chain's confirmations, verified by the LayerZero Labs DVN here
  await write(cl, me_.endpoint, EndpointAbi, "setConfig", [token, me_.sendUln302, [
    { eid: other.eid, configType: 1, config: exec(me_.executor) },
    { eid: other.eid, configType: 2, config: uln(me_.dvn, me_.confirmations) },
  ]]);
  // inbound (other -> this chain): the other chain's confirmations, verified by the LayerZero Labs DVN here
  await write(cl, me_.endpoint, EndpointAbi, "setConfig", [token, me_.receiveUln302, [{ eid: other.eid, configType: 2, config: uln(me_.dvn, other.confirmations) }]]);
  await write(cl, token, art.abi, "setEnforcedOptions", [[{ eid: other.eid, msgType: 1, options: LZ_RECEIVE_80K }]]);
}

const bal = (cl: typeof H, t: Address, a: Address) => cl.pub.readContract({ address: t, abi: art.abi, functionName: "balanceOf", args: [a] }) as Promise<bigint>;
const supply = (cl: typeof H, t: Address) => cl.pub.readContract({ address: t, abi: art.abi, functionName: "totalSupply" }) as Promise<bigint>;

async function sendAcross(from: typeof H, fromToken: Address, to: typeof H, toToken: Address, dst: any, amount: bigint, label: string) {
  const p = { dstEid: dst.eid, to: peer(me.address), amountLD: amount, minAmountLD: amount, extraOptions: "0x", composeMsg: "0x", oftCmd: "0x" };
  const fee = (await from.pub.readContract({ address: fromToken, abi: art.abi, functionName: "quoteSend", args: [p, false] })) as { nativeFee: bigint; lzTokenFee: bigint };
  const before = await bal(to, toToken, me.address);
  const hash = await write(from, fromToken, art.abi, "send", [p, fee, me.address], fee.nativeFee);
  console.log(`  ${label}: sent ${fmt(amount)} · LayerZero fee ${formatUnits(fee.nativeFee, 18)} ETH · tx ${hash}`);
  console.log(`    track: https://testnet.layerzeroscan.com/tx/${hash}`);
  const start = Date.now();
  for (;;) {
    const now = await bal(to, toToken, me.address);
    if (now - before === amount) {
      console.log(`    arrived after ${Math.round((Date.now() - start) / 1000)} s`);
      return true;
    }
    if (Date.now() - start > 20 * 60_000) {
      console.log("    not arrived after 20 minutes");
      return false;
    }
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

// ------------------------------------------------------------------ deploy + configure (or reuse)
let home: Address, away: Address;
if (process.env.KS_TOKEN && existsSync(process.env.KS_TOKEN)) {
  ({ home, away } = JSON.parse(readFileSync(process.env.KS_TOKEN, "utf8")));
  console.log(`reusing ${home} (Base Sepolia) · ${away} (Ethereum Sepolia)`);
} else {
  console.log(`Deploying ${NAME} (${SYMBOL}), supply ${fmt(SUPPLY)}, owner ${me.address}`);
  home = await deploy(H, HOME, me.address, SUPPLY);
  console.log(`  Base Sepolia (home)  ${home}`);
  away = await deploy(A, AWAY, "0x0000000000000000000000000000000000000000", 0n);
  console.log(`  Ethereum Sepolia     ${away}`);
  await wire(H, HOME, home, AWAY, away);
  await wire(A, AWAY, away, HOME, home);
  writeFileSync(OUT, JSON.stringify({
    name: NAME, symbol: SYMBOL, decimals: 18, supply: SUPPLY.toString(), owner: me.address,
    home, away, homeChain: "base-sepolia", awayChain: "ethereum-sepolia", deployedAt: new Date().toISOString(),
  }, null, 2));
  console.log(`  saved ${OUT}`);
}

// ------------------------------------------------------------------ live: Base -> Ethereum and back
const results: [string, boolean, string][] = [];
const [s0h, s0a] = await Promise.all([supply(H, home), supply(A, away)]);
console.log(`\nBefore: Base ${fmt(s0h)} · Ethereum ${fmt(s0a)} · total ${fmt(s0h + s0a)}`);
const ok1 = await sendAcross(H, home, A, away, AWAY, parseUnits("1000", 18), "Base Sepolia → Ethereum Sepolia");
const [s1h, s1a] = await Promise.all([supply(H, home), supply(A, away)]);
results.push(["Base → Ethereum", ok1 && s1a - s0a === parseUnits("1000", 18) && s0h - s1h === parseUnits("1000", 18), `Base supply ${fmt(s1h)} · Ethereum ${fmt(s1a)}`]);
results.push(["Total unchanged", s1h + s1a === s0h + s0a, `total ${fmt(s1h + s1a)}`]);
const ok2 = await sendAcross(A, away, H, home, HOME, parseUnits("400", 18), "Ethereum Sepolia → Base Sepolia");
const [s2h, s2a] = await Promise.all([supply(H, home), supply(A, away)]);
results.push(["Ethereum → Base", ok2 && s2h - s1h === parseUnits("400", 18), `Base supply ${fmt(s2h)} · Ethereum ${fmt(s2a)}`]);
results.push(["Total unchanged", s2h + s2a === s0h + s0a, `total ${fmt(s2h + s2a)}`]);

console.log("\nSUMMARY");
for (const [t, pass, got] of results) console.log(`  ${pass ? "PASS" : "FAIL"}  ${t.padEnd(17)} ${got}`);
process.exit(results.every((r) => r[1]) ? 0 : 1);
