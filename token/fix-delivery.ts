// Recover a LayerZero message that was verified but not delivered (e.g. the enforced lzReceive gas was too low for a
// first receive), and raise the enforced gas on both sides. Delivery on LayerZero V2 is permissionless: anyone may call
// EndpointV2.lzReceive for a verified message, paying the gas.
//   KS_DEPLOYER_KEY=0x… SRC_TX=0x<send tx on Base Sepolia> npx tsx token/fix-delivery.ts
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, decodeEventLog, http, parseAbiItem, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const art = JSON.parse(readFileSync("token/KillToken.artifact.json", "utf8")) as { abi: any[] };
const lz = JSON.parse(readFileSync("token/layerzero-testnet.json", "utf8")).chains as Record<string, any>;
const tok = JSON.parse(readFileSync("token/kill-testnet.json", "utf8")) as { home: Address; away: Address };
const me = privateKeyToAccount(process.env.KS_DEPLOYER_KEY as Hex);
const GAS = BigInt(process.env.LZ_RECEIVE_GAS ?? 200_000);
// type-3 options: 0x0003 | executor worker (01) | size 17 (0011) | lzReceive (01) | uint128 gas
const opt = (gas: bigint): Hex => `0x0003010011${"01"}${gas.toString(16).padStart(32, "0")}` as Hex;

function clients(c: any) {
  const chain = { id: c.chainId, name: `chain-${c.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [c.rpc] } } };
  return { pub: createPublicClient({ chain, transport: http(c.rpc) }), wal: createWalletClient({ account: me, chain, transport: http(c.rpc) }) };
}
const H = clients(lz["base-sepolia"]);
const A = clients(lz["ethereum-sepolia"]);

// 1. raise the enforced lzReceive gas on both sides
for (const [cl, token, other] of [[H, tok.home, lz["ethereum-sepolia"]], [A, tok.away, lz["base-sepolia"]]] as const) {
  const hash = await cl.wal.writeContract({ address: token, abi: art.abi, functionName: "setEnforcedOptions", args: [[{ eid: other.eid, msgType: 1, options: opt(GAS) }]] } as any);
  const r = await cl.pub.waitForTransactionReceipt({ hash });
  console.log(`enforced lzReceive gas ${GAS} on ${token} for eid ${other.eid}: ${r.status}`);
}

// 2. deliver the stuck message: read the packet from the source tx, call the destination endpoint's lzReceive
if (process.env.SRC_TX) {
  const PacketSent = parseAbiItem("event PacketSent(bytes encodedPayload, bytes options, address sendLibrary)");
  const rc = await H.pub.getTransactionReceipt({ hash: process.env.SRC_TX as Hex });
  let packet: Hex | undefined;
  for (const l of rc.logs) {
    try {
      const e = decodeEventLog({ abi: [PacketSent], data: l.data, topics: l.topics });
      packet = e.args.encodedPayload as Hex;
    } catch {}
  }
  if (!packet) throw new Error("no PacketSent in that tx");
  // PacketV1: version(1) nonce(8) srcEid(4) sender(32) dstEid(4) receiver(32) guid(32) message(...)
  const b = packet.slice(2);
  const at = (o: number, n: number) => `0x${b.slice(o * 2, (o + n) * 2)}` as Hex;
  const nonce = BigInt(at(1, 8));
  const srcEid = Number(BigInt(at(9, 4)));
  const sender = at(13, 32);
  const receiver = `0x${b.slice((49 + 12) * 2, 81 * 2)}` as Address;
  const guid = at(81, 32);
  const message = `0x${b.slice(113 * 2)}` as Hex;
  console.log(`packet nonce ${nonce} from eid ${srcEid} to ${receiver} guid ${guid}`);
  const EndpointAbi = [{
    type: "function", name: "lzReceive", stateMutability: "payable",
    inputs: [
      { name: "_origin", type: "tuple", components: [{ name: "srcEid", type: "uint32" }, { name: "sender", type: "bytes32" }, { name: "nonce", type: "uint64" }] },
      { name: "_receiver", type: "address" }, { name: "_guid", type: "bytes32" }, { name: "_message", type: "bytes" }, { name: "_extraData", type: "bytes" },
    ],
    outputs: [],
  }] as const;
  const hash = await A.wal.writeContract({
    address: lz["ethereum-sepolia"].endpoint, abi: EndpointAbi, functionName: "lzReceive",
    args: [{ srcEid, sender, nonce }, receiver, guid, message, "0x"], gas: 400_000n,
  });
  const r = await A.pub.waitForTransactionReceipt({ hash });
  const used = r.gasUsed;
  const bal = await A.pub.readContract({ address: tok.away, abi: art.abi, functionName: "totalSupply" });
  console.log(`delivered on Ethereum Sepolia: ${r.status} · gas used ${used} · tx ${hash} · supply there now ${bal}`);
}
