// Killswitch on Solana: the program's addresses and the exact payment request an agent signs. Shared by the relay,
// the agent SDK and the test scripts, so they all build the same bytes the program checks (op_message in
// solana/programs/killswitch/src/lib.rs).
import { Ed25519Program, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import idl from "../solana/killswitch.idl.json";

export const KILLSWITCH_SOLANA_IDL = idl;
/** $KILL staking and guardian bonds on Solana (solana/programs/ks_kill). */
export { default as KS_KILL_IDL } from "../solana/ks_kill.idl.json";
export const KILLSWITCH_PROGRAM_ID = new PublicKey(idl.address);
const OP_TAG = Buffer.from("KILLSWITCH_OP_V1");

export const walletPda = (owner: PublicKey, salt: Uint8Array) =>
  PublicKey.findProgramAddressSync([Buffer.from("wallet"), owner.toBuffer(), Buffer.from(salt)], KILLSWITCH_PROGRAM_ID)[0];
/** Funding from the owner's own wallet for one token (set_funding). */
export const fundingPda = (wallet: PublicKey, mint: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("funding"), wallet.toBuffer(), mint.toBuffer()], KILLSWITCH_PROGRAM_ID)[0];
export const vaultPda = (wallet: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("vault"), wallet.toBuffer()], KILLSWITCH_PROGRAM_ID)[0];
export const agentPda = (wallet: PublicKey, agentId: Uint8Array) =>
  PublicKey.findProgramAddressSync([Buffer.from("agent"), wallet.toBuffer(), Buffer.from(agentId)], KILLSWITCH_PROGRAM_ID)[0];
/** An agent's swap permission: the exchange it may use and the tokens it may buy. */
export const swapRulesPda = (wallet: PublicKey, agentId: Uint8Array) =>
  PublicKey.findProgramAddressSync([Buffer.from("swap"), wallet.toBuffer(), Buffer.from(agentId)], KILLSWITCH_PROGRAM_ID)[0];

const u64le = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const i64le = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(v);
  return b;
};

/** The exact bytes an agent signs for one payment: tag | program | wallet | agent | mint | to | amount | nonce | deadline. */
export function opMessage(p: { wallet: PublicKey; agentId: Uint8Array; mint: PublicKey; to: PublicKey; amount: bigint; nonce: bigint; deadline: bigint }) {
  return Buffer.concat([
    OP_TAG, KILLSWITCH_PROGRAM_ID.toBuffer(), p.wallet.toBuffer(), Buffer.from(p.agentId), p.mint.toBuffer(), p.to.toBuffer(),
    u64le(p.amount), u64le(p.nonce), i64le(p.deadline),
  ]);
}

const SWAP_TAG = Buffer.from("KILLSWITCH_SW_V1");
/** The exact bytes an agent signs for one swap (swap_message in the program):
 *  tag | program | wallet | agent | sell mint | buy mint | amount in | min out | exchange program | nonce | deadline. */
export function swapMessage(p: { wallet: PublicKey; agentId: Uint8Array; sell: PublicKey; buy: PublicKey; amountIn: bigint; minOut: bigint; dex: PublicKey; nonce: bigint; deadline: bigint }) {
  return Buffer.concat([
    SWAP_TAG, KILLSWITCH_PROGRAM_ID.toBuffer(), p.wallet.toBuffer(), Buffer.from(p.agentId), p.sell.toBuffer(), p.buy.toBuffer(),
    u64le(p.amountIn), u64le(p.minOut), p.dex.toBuffer(), u64le(p.nonce), i64le(p.deadline),
  ]);
}

/** The agent's signature over a payment request (its session key is an ed25519 key; secretKey = 64-byte Solana form). */
export function signOp(secretKey: Uint8Array, message: Uint8Array) {
  return ed25519.sign(message, secretKey.slice(0, 32));
}

/** The ed25519 verification instruction that must come right before agent_transfer (key, signature, message inline). */
export function ed25519Instruction(publicKey: PublicKey, message: Uint8Array, signature: Uint8Array): TransactionInstruction {
  return Ed25519Program.createInstructionWithPublicKey({ publicKey: publicKey.toBytes(), message, signature });
}
