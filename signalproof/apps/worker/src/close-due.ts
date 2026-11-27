// Closes every open trade whose horizon has passed, for ALL vaults of the
// program. Closing is permissionless; this operator just pays the fees.
// Schedule it every few minutes.
import { env } from "./config.js";
import { SignalProofClient } from "./sdk.js";

async function main(): Promise<void> {
  const client = await SignalProofClient.connect(env.operatorKeypairPath());
  const now = Math.floor(Date.now() / 1000);
  const trades = await client.allTrades();
  const due = trades.filter(({ account }) => account.status === 0 && Number(account.closeDue.toString()) <= now);
  console.log(`SignalProof closer | trades=${trades.length} due=${due.length}`);

  for (const { publicKey, account } of due) {
    try {
      const { signatures, exitPublishTime } = await client.closeTrade(publicKey, account);
      const closed = await client.program.account.trade.fetch(publicKey);
      console.log(`[closed] ${publicKey.toBase58()} #${account.index} pnl=$${(Number(closed.pnlUsdE6.toString()) / 1e6).toFixed(2)} return=${Number(closed.returnBps.toString()) / 100}% exit_publish=${exitPublishTime} tx=${signatures.join(",")}`);
    } catch (error) {
      console.error(`[close-error] ${publicKey.toBase58()}: ${(error as Error).message}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
