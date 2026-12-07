// Deploys a new KillswitchFactory (new wallets get the current contract) and keeps the old one in the deployment as a
// previous factory, so wallets made before keep working. Tokens and DEX stay as they are.
//   KS_DEPLOYMENT=deployments/84532.json KS_RPC=https://sepolia.base.org KS_DEPLOYER_KEY=0x… KS_OUT=deployments/84532.json \
//     npx tsx scripts/deploy-factory.ts
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { KillswitchFactoryAbi } from "../shared/abi.js";
import type { Deployment } from "../shared/protocol.js";

const file = process.env.KS_DEPLOYMENT ?? "deployments/current.json";
const out = process.env.KS_OUT ?? file;
const dep: Deployment = JSON.parse(readFileSync(file, "utf8"));
const rpc = process.env.KS_RPC ?? dep.rpc;
const key = process.env.KS_DEPLOYER_KEY as Hex | undefined;
if (!key) throw new Error("KS_DEPLOYER_KEY is required");
const chain = { id: dep.chainId, name: `chain-${dep.chainId}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc) });
const wallet = createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(rpc) });
const bytecode = JSON.parse(readFileSync("shared/bytecode.json", "utf8")) as Record<string, Hex>;

const hash = await wallet.deployContract({ abi: KillswitchFactoryAbi, bytecode: bytecode.KillswitchFactory, args: [] });
const r = await pub.waitForTransactionReceipt({ hash });
if (r.status !== "success" || !r.contractAddress) throw new Error("factory deployment failed");
const next: Deployment = {
  ...dep,
  factory: r.contractAddress,
  deployedAt: Number(r.blockNumber),
  previousFactories: [{ address: dep.factory, deployedAt: dep.deployedAt }, ...(dep.previousFactories ?? [])],
};
writeFileSync(out, JSON.stringify(next, null, 2));
console.log(`new factory ${r.contractAddress} (block ${r.blockNumber}); previous ${dep.factory} kept · saved ${out}`);
