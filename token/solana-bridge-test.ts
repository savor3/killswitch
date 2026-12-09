// $KILL Base Sepolia -> Solana devnet through LayerZero: sends KILL from the Base owner to a Solana address and waits
// until it arrives there. The Solana side is LayerZero's Solana OFT (token/solana-oft-testnet.json).
//   KS_DEPLOYER_KEY=0x… KS_SOLANA_RPC=… npx tsx token/solana-bridge-test.ts <solana-recipient> <amount>
import { createPublicClient, createWalletClient, formatUnits, http, parseUnits, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { readFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";

const kill = JSON.parse(readFileSync(new URL("./kill-testnet.json", import.meta.url), "utf8"));
const sol = JSON.parse(readFileSync(new URL("./solana-oft-testnet.json", import.meta.url), "utf8"));
const art = JSON.parse(readFileSync(new URL("./out/KillToken.sol/KillToken.json", import.meta.url), "utf8"));
const [recipient, amountStr = "100"] = process.argv.slice(2);
const me = privateKeyToAccount(process.env.KS_DEPLOYER_KEY as Hex);
const pub = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
const wallet = createWalletClient({ account: me, chain: baseSepolia, transport: http("https://sepolia.base.org") });
const conn = new Connection(process.env.KS_SOLANA_RPC ?? "https://api.devnet.solana.com", "confirmed");
const home = kill.home as Address;
const to = new PublicKey(recipient);
const ata = getAssociatedTokenAddressSync(new PublicKey(sol.mint), to);
const solBal = async () => BigInt((await conn.getTokenAccountBalance(ata).catch(() => ({ value: { amount: "0" } }))).value.amount);
const read = (fn: string, args: unknown[] = []) => pub.readContract({ address: home, abi: art.abi, functionName: fn, args }) as Promise<any>;

const amount = parseUnits(amountStr, 18);
const p = { dstEid: sol.eid, to: toHex(to.toBytes()), amountLD: amount, minAmountLD: amount, extraOptions: "0x" as Hex, composeMsg: "0x" as Hex, oftCmd: "0x" as Hex };
const supply0: bigint = await read("totalSupply");
const b0: bigint = await read("balanceOf", [me.address]);
const s0: bigint = await solBal();
console.log(`Base: owner holds ${formatUnits(b0, 18)} KILL, Base supply ${formatUnits(supply0, 18)} · Solana ${recipient}: ${formatUnits(s0, sol.localDecimals)} KILL`);
const fee = (await read("quoteSend", [p, false])) as { nativeFee: bigint; lzTokenFee: bigint };
const hash = await wallet.writeContract({ address: home, abi: art.abi, functionName: "send", args: [p, fee, me.address], value: fee.nativeFee });
await pub.waitForTransactionReceipt({ hash });
console.log(`sent ${amountStr} KILL · LayerZero fee ${formatUnits(fee.nativeFee, 18)} ETH · tx ${hash}\n  track: https://testnet.layerzeroscan.com/tx/${hash}`);
const start = Date.now();
for (;;) {
  const s = await solBal();
  if (s - s0 === parseUnits(amountStr, sol.localDecimals)) {
    const supply1: bigint = await read("totalSupply");
    console.log(`arrived on Solana after ${Math.round((Date.now() - start) / 1000)} s: ${formatUnits(s, sol.localDecimals)} KILL`);
    console.log(`Base supply ${formatUnits(supply0, 18)} -> ${formatUnits(supply1, 18)} (burned ${formatUnits(supply0 - supply1, 18)}); minted on Solana ${formatUnits(s - s0, sol.localDecimals)}: total unchanged`);
    console.log(`PASS  Base -> Solana`);
    process.exit(0);
  }
  if (Date.now() - start > 20 * 60_000) {
    console.log("FAIL  not arrived after 20 minutes");
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 15_000));
}
