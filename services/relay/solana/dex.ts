// The exchange agents swap through, as the relay sees it: a quote, and the exchange's own instruction and accounts
// for agent_swap (the program runs it with the wallet's vault as the user, and measures the wallet around it).
// Devnet: the Killswitch test exchange (one pool at an operator price; Jupiter runs only on mainnet). Mainnet will
// use Jupiter here, behind the same two calls.
import anchor from "@anchor-lang/core";
import { PublicKey, type AccountMeta } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import testdexIdl from "../../../solana/ks_testdex.idl.json";
import { ClientError } from "../guardian.js";

const { Program, BorshCoder } = anchor;

export type DexPool = { mintA: string; mintB: string; pool: string };
export type DexConfig = { kind: "testdex"; program: string; pools: DexPool[] };
export type Quote = { out: bigint; price: string; pool: string };

export function makeDex(cfg: DexConfig | undefined, conn: import("@solana/web3.js").Connection) {
  if (!cfg) return null;
  if (cfg.kind !== "testdex") throw new Error(`unknown exchange kind ${(cfg as any).kind}`);
  const programId = new PublicKey(cfg.program);
  const coder = new BorshCoder(testdexIdl as any);
  const program = new Program({ ...(testdexIdl as any), address: programId.toBase58() }, { connection: conn } as any);

  function poolFor(sell: PublicKey, buy: PublicKey) {
    const p = cfg!.pools.find((x) => (x.mintA === sell.toBase58() && x.mintB === buy.toBase58()) || (x.mintB === sell.toBase58() && x.mintA === buy.toBase58()));
    if (!p) throw new ClientError("no exchange pool for these two tokens");
    return { ...p, address: new PublicKey(p.pool), aToB: p.mintA === sell.toBase58() };
  }

  return {
    programId,
    /** What `amountIn` of `sell` buys now. */
    async quote(sell: PublicKey, buy: PublicKey, amountIn: bigint): Promise<Quote> {
      const p = poolFor(sell, buy);
      const acc = await (program.account as any).pool.fetch(p.address);
      const [num, den] = [BigInt(acc.num.toString()), BigInt(acc.den.toString())];
      const out = p.aToB ? (amountIn * num) / den : (amountIn * den) / num;
      return { out, price: `${num}/${den}`, pool: p.pool };
    },
    /** The exchange's instruction and accounts, with `vault` as the user (it does not sign the transaction). */
    instruction(sell: PublicKey, buy: PublicKey, amountIn: bigint, minOut: bigint, vault: PublicKey): { data: Buffer; accounts: AccountMeta[] } {
      const p = poolFor(sell, buy);
      const data = coder.instruction.encode("swap", { amount_in: new anchor.BN(amountIn.toString()), min_out: new anchor.BN(minOut.toString()) });
      const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);
      const accounts: AccountMeta[] = [
        { pubkey: vault, isSigner: false, isWritable: false }, // user (the program signs for it)
        { pubkey: p.address, isSigner: false, isWritable: false },
        { pubkey: sell, isSigner: false, isWritable: false },
        { pubkey: buy, isSigner: false, isWritable: false },
        { pubkey: ata(sell, vault), isSigner: false, isWritable: true },
        { pubkey: ata(buy, vault), isSigner: false, isWritable: true },
        { pubkey: ata(sell, p.address), isSigner: false, isWritable: true },
        { pubkey: ata(buy, p.address), isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ];
      return { data, accounts };
    },
  };
}
export type Dex = NonNullable<ReturnType<typeof makeDex>>;
