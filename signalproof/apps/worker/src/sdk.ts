// SignalProof SDK: everything an agent needs to trade through a vault.
//
//   const sp = await SignalProofClient.connect(agentKeypairPath);
//   await sp.executeWithEvidence({ manifest, feedId, direction, notionalUsd, horizonSecs });
//
// The SDK archives the evidence manifest, fetches a fresh signed Pyth update and
// sends one transaction that records the evidence hash and opens the position.
import fs from "node:fs/promises";
import { Keypair, PublicKey, SystemProgram, Connection, VersionedTransaction, Transaction } from "@solana/web3.js";
// @coral-xyz/anchor is CommonJS: Node's ESM loader does not expose `BN` as a
// named export, so take the runtime values from the default export.
import anchor from "@coral-xyz/anchor";
import type { Wallet, Idl } from "@coral-xyz/anchor";
import {
  PythSolanaReceiver,
  PRO_COMPATIBLE_PUSH_ORACLE_PROGRAM_ID,
  PRO_COMPATIBLE_RECEIVER_PROGRAM_ID,
  PRO_COMPATIBLE_WORMHOLE_PROGRAM_ID,
} from "@pythnetwork/pyth-solana-receiver";
import { IDL_PATH, env, expandHome, normalizeFeedId } from "./config.js";
import { archiveEvidence } from "./archive.js";
import { binaryData, latestSignedUpdates, parsedPublishTime, signedUpdatesAtOrAfter } from "./pyth.js";
import { usdToE6 } from "./rules.js";
import type { Direction, EvidenceManifest } from "./types.js";

const { AnchorProvider, BN, Program } = anchor;

class KeypairWallet implements Wallet {
  constructor(readonly payer: Keypair) {}
  get publicKey(): PublicKey { return this.payer.publicKey; }
  async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
    if (tx instanceof VersionedTransaction) tx.sign([this.payer]);
    else tx.partialSign(this.payer);
    return tx;
  }
  async signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]> {
    for (const tx of txs) await this.signTransaction(tx);
    return txs;
  }
}

export async function loadKeypair(filePath: string): Promise<Keypair> {
  const secret = JSON.parse(await fs.readFile(expandHome(filePath), "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

const feedIdHex0x = (feedId: string) => `0x${normalizeFeedId(feedId)}`;
const feedIdBytes = (feedId: string) => Array.from(Buffer.from(normalizeFeedId(feedId), "hex"));

export interface TradeRecord {
  vault: string;
  trade: string;
  index: number;
  evidenceHashHex: string;
  archiveRef: string;
  signatures: string[];
  openedSlot: number;
  closeDue: number;
}

export class SignalProofClient {
  private constructor(
    readonly connection: Connection,
    readonly wallet: KeypairWallet,
    readonly program: any,
    readonly receiver: PythSolanaReceiver,
    readonly programId: PublicKey
  ) {}

  static async connect(keypairPath: string): Promise<SignalProofClient> {
    const payer = await loadKeypair(keypairPath);
    const wallet = new KeypairWallet(payer);
    const connection = new Connection(env.solanaRpcUrl(), { commitment: "confirmed" });
    const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed", preflightCommitment: "confirmed" });
    const idl = JSON.parse(await fs.readFile(IDL_PATH, "utf8")) as Idl;
    const idlAddress = (idl as any).address as string | undefined;
    if (idlAddress && idlAddress !== env.programId()) {
      throw new Error(`PROGRAM_ID (${env.programId()}) does not match target/idl/signalproof.json (${idlAddress}). Run anchor keys sync && anchor build, then update .env.`);
    }
    const program = new Program(idl, provider) as any;
    const receiver = new PythSolanaReceiver({
      connection,
      wallet,
      pushOracleProgramId: PRO_COMPATIBLE_PUSH_ORACLE_PROGRAM_ID,
      receiverProgramId: PRO_COMPATIBLE_RECEIVER_PROGRAM_ID,
      wormholeProgramId: PRO_COMPATIBLE_WORMHOLE_PROGRAM_ID,
    });
    return new SignalProofClient(connection, wallet, program, receiver, new PublicKey(env.programId()));
  }

  get publicKey(): PublicKey { return this.wallet.publicKey; }

  vaultPda(agent: PublicKey = this.publicKey): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from("vault"), agent.toBuffer()], this.programId)[0];
  }

  tradePda(vault: PublicKey, index: number | bigint): PublicKey {
    const le = Buffer.alloc(8);
    le.writeBigUInt64LE(BigInt(index));
    return PublicKey.findProgramAddressSync([Buffer.from("trade"), vault.toBuffer(), le], this.programId)[0];
  }

  openPositionPda(vault: PublicKey, feedId: string): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from("open"), vault.toBuffer(), Buffer.from(feedIdBytes(feedId))], this.programId)[0];
  }

  async fetchVault(agent: PublicKey = this.publicKey): Promise<any | null> {
    return this.program.account.vault.fetchNullable(this.vaultPda(agent));
  }

  async hasOpenPosition(feedId: string, agent: PublicKey = this.publicKey): Promise<boolean> {
    const info = await this.connection.getAccountInfo(this.openPositionPda(this.vaultPda(agent), feedId));
    return info !== null;
  }

  /** Called by the operator (payer) for an agent's public key. */
  async createVault(agent: PublicKey, label: string, startingCashUsd: number): Promise<string> {
    const vault = this.vaultPda(agent);
    return this.program.methods
      .createVault(agent, label, new BN(usdToE6(startingCashUsd).toString()))
      .accountsPartial({ authority: this.publicKey, vault, systemProgram: SystemProgram.programId })
      .rpc();
  }

  private async sendWithPythUpdate(updateData: string[], buildIx: (priceUpdate: PublicKey) => Promise<any>, feedId: string): Promise<string[]> {
    const builder = this.receiver.newTransactionBuilder({ closeUpdateAccounts: true });
    await builder.addPostPriceUpdates(updateData);
    await builder.addPriceConsumerInstructions(async (getPriceUpdateAccount: (id: string) => PublicKey) => {
      const instruction = await buildIx(getPriceUpdateAccount(feedIdHex0x(feedId)));
      return [{ instruction, signers: [] }];
    });
    const transactions = await builder.buildVersionedTransactions({ computeUnitPriceMicroLamports: 50_000 });
    const signatures: string[] = await this.receiver.provider.sendAll(transactions, { skipPreflight: false });
    for (const signature of signatures) {
      const confirmation = await this.connection.confirmTransaction(signature, "confirmed");
      if (confirmation.value.err) throw new Error(`Transaction ${signature} failed: ${JSON.stringify(confirmation.value.err)}`);
    }
    return signatures;
  }

  /** Archives the evidence and opens the paper position in one program instruction. */
  async executeWithEvidence(input: {
    manifest: EvidenceManifest;
    feedId: string;
    direction: Direction;
    notionalUsd: number;
    horizonSecs: number;
  }): Promise<TradeRecord> {
    const vault = this.vaultPda();
    const vaultAccount = await this.fetchVault();
    if (!vaultAccount) throw new Error(`No vault for agent ${this.publicKey.toBase58()}. Run: npm run create-vaults`);
    const index = Number(vaultAccount.tradeCount.toString());
    const trade = this.tradePda(vault, index);
    const openPosition = this.openPositionPda(vault, input.feedId);

    const archived = await archiveEvidence(input.manifest);
    const pyth = await latestSignedUpdates([normalizeFeedId(input.feedId)]);

    const signatures = await this.sendWithPythUpdate(binaryData(pyth), (priceUpdate) =>
      this.program.methods
        .executeWithEvidence({
          evidenceHash: Array.from(archived.sha256),
          archiveRef: archived.archiveRef,
          feedId: feedIdBytes(input.feedId),
          direction: input.direction === "long" ? 0 : 1,
          notionalUsdE6: new BN(usdToE6(input.notionalUsd).toString()),
          horizonSecs: new BN(input.horizonSecs),
        })
        .accountsPartial({ agent: this.publicKey, vault, trade, openPosition, priceUpdate, systemProgram: SystemProgram.programId })
        .instruction(),
      input.feedId
    );

    const onChain = await this.program.account.trade.fetch(trade);
    return {
      vault: vault.toBase58(),
      trade: trade.toBase58(),
      index,
      evidenceHashHex: archived.sha256Hex,
      archiveRef: archived.archiveRef,
      signatures,
      openedSlot: Number(onChain.openedSlot.toString()),
      closeDue: Number(onChain.closeDue.toString()),
    };
  }

  /** Lists every trade account of this program (all vaults). */
  async allTrades(): Promise<Array<{ publicKey: PublicKey; account: any }>> {
    return this.program.account.trade.all();
  }

  async allVaults(): Promise<Array<{ publicKey: PublicKey; account: any }>> {
    return this.program.account.vault.all();
  }

  /** Permissionless close using the first Pyth update at/after close_due. */
  async closeTrade(tradeAddress: PublicKey, account: any): Promise<{ signatures: string[]; exitPublishTime: number }> {
    const feedId = Buffer.from(account.feedId as number[]).toString("hex");
    const closeDue = Number(account.closeDue.toString());
    const response = await signedUpdatesAtOrAfter(closeDue, [feedId]);
    const publishTime = parsedPublishTime(response, feedId);
    if (!publishTime || publishTime < closeDue || publishTime > closeDue + env.closeWindowSecs()) {
      throw new Error(`Pyth publish_time ${publishTime} is outside [${closeDue}, ${closeDue + env.closeWindowSecs()}]`);
    }
    const vault = account.vault as PublicKey;
    const openPosition = this.openPositionPda(vault, feedId);
    const open = await this.program.account.openPosition.fetch(openPosition);
    const signatures = await this.sendWithPythUpdate(binaryData(response), (priceUpdate) =>
      this.program.methods
        .closeTrade(new BN(account.index.toString()))
        .accountsPartial({ closer: this.publicKey, vault, trade: tradeAddress, openPosition, rentReceiver: open.rentPayer, priceUpdate })
        .instruction(),
      feedId
    );
    return { signatures, exitPublishTime: publishTime };
  }
}
