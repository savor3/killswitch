// Agent keys the hosted MCP signs with (claude.ai, ChatGPT): made here, stored only encrypted.
// AES-256-GCM under a master key from the environment (KS_MASTER_KEY, 32 bytes hex). On a mainnet this master key
// belongs in a KMS; the encrypted keys stay where they are.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { dep } from "./chain.js";

// Local chain only: a fixed, public master key, so a local relay starts without setup. Never on a real network.
const LOCAL_MASTER = "6b696c6c7377697463682d6c6f63616c2d6f6e6c792d6d61737465722d6b6579";

function masterKey(): Buffer | null {
  const v = process.env.KS_MASTER_KEY ?? (dep.chainId === 31337 ? LOCAL_MASTER : "");
  if (!v) return null;
  const k = Buffer.from(v.replace(/^0x/, ""), "hex");
  if (k.length !== 32) throw new Error("KS_MASTER_KEY must be 32 bytes of hex (64 characters)");
  return k;
}
const MASTER = masterKey();

/** Whether hosted connections can be made: they need the master key. */
export const keystoreReady = () => MASTER !== null;

/** A new agent key: its address, and the private key encrypted for storage ("v1:iv:tag:ciphertext", hex). */
export function newAgentKey(): { address: Address; sealed: string } {
  if (!MASTER) throw new Error("KS_MASTER_KEY is not set: hosted connections are off");
  const pk = generatePrivateKey();
  return { address: privateKeyToAccount(pk).address, sealed: seal(pk) };
}

export function seal(secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", MASTER!, iv);
  const ct = Buffer.concat([c.update(secret, "utf8"), c.final()]);
  return ["v1", iv.toString("hex"), c.getAuthTag().toString("hex"), ct.toString("hex")].join(":");
}

export function unseal(sealed: string): Hex {
  if (!MASTER) throw new Error("KS_MASTER_KEY is not set");
  const [v, iv, tag, ct] = sealed.split(":");
  if (v !== "v1") throw new Error("unknown key format");
  const d = createDecipheriv("aes-256-gcm", MASTER, Buffer.from(iv, "hex"));
  d.setAuthTag(Buffer.from(tag, "hex"));
  return Buffer.concat([d.update(Buffer.from(ct, "hex")), d.final()]).toString("utf8") as Hex;
}
