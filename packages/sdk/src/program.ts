import anchor, { AnchorProvider, Program } from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import idlJson from "./idl/cupped.json";

export const IDL = idlJson as anchor.Idl;

// Program normalizes the IDL to camelCase; reuse its coder for raw RPC account/log decoding.
const dummyProvider = new AnchorProvider(
  new Connection("http://localhost:8899", "confirmed"),
  anchorWallet(Keypair.generate()) as any,
  { commitment: "confirmed" },
);
export const coder = new Program(IDL, dummyProvider).coder as any;

/** Provider wallet backed by a local keypair. partialSign preserves any extra signers. */
export function anchorWallet(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async (tx: any) => {
      if (typeof tx.partialSign === "function") tx.partialSign(kp);
      else tx.sign(kp);
      return tx;
    },
    signAllTransactions: async (txs: any[]) => {
      for (const tx of txs) {
        if (typeof tx.partialSign === "function") tx.partialSign(kp);
        else tx.sign(kp);
      }
      return txs;
    },
  };
}

export function makeProgram(
  connection: Connection,
  kp: Keypair,
): { program: any; provider: AnchorProvider } {
  const provider = new AnchorProvider(connection, anchorWallet(kp) as any, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program: any = new Program(IDL, provider);
  return { program, provider };
}

export function decodeAccount<T = any>(accountName: string, data: Buffer): T {
  const normalized = accountName.charAt(0).toLowerCase() + accountName.slice(1);
  return coder.accounts.decode(normalized, data) as T;
}

export interface DecodedEvent {
  name: string;
  data: any;
}

/** Decode Anchor events from transaction log lines ("Program data: <base64>"). */
export function decodeEventsFromLogs(logs: string[]): DecodedEvent[] {
  const out: DecodedEvent[] = [];
  for (const line of logs) {
    const marker = "Program data: ";
    const i = line.indexOf(marker);
    if (i < 0) continue;
    try {
      const ev = (coder as any).events.decode(line.slice(i + marker.length).trim());
      if (ev) out.push(ev);
    } catch {
      // ignore non-event program data
    }
  }
  return out;
}

export function remaining(pubkeys: PublicKey[], isWritable = true) {
  return pubkeys.map((pubkey) => ({ pubkey, isWritable, isSigner: false }));
}

export async function transferLamports(
  connection: Connection,
  payer: Keypair,
  recipient: PublicKey,
  lamports: bigint | number,
): Promise<string> {
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: recipient,
      lamports,
    }),
  );
  return sendAndConfirmTransaction(connection, tx, [payer], { commitment: "confirmed" });
}
