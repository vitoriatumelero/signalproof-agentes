// Exports the public scoreboard: reads every vault and trade from the chain and
// copies the matching evidence files, so the static page in /public can be
// deployed anywhere (Vercel, Netlify, GitHub Pages). The page re-verifies each
// evidence hash against the chain itself; this JSON is only an index.
import fs from "node:fs/promises";
import path from "node:path";
import { ARCHIVE_DIR } from "./archive.js";
import { PUBLIC_DIR, env, loadAgentsFile, normalizeFeedId } from "./config.js";
import { SignalProofClient } from "./sdk.js";

const num = (v: any) => Number(v.toString());

async function main(): Promise<void> {
  const { assets, agents } = loadAgentsFile();
  const symbolByFeed = new Map(assets.filter((a) => a.feedId).map((a) => [normalizeFeedId(a.feedId), a.symbol]));
  const client = await SignalProofClient.connect(env.operatorKeypairPath());
  const [vaults, trades] = await Promise.all([client.allVaults(), client.allTrades()]);

  const evidenceDir = path.join(PUBLIC_DIR, "evidence");
  await fs.mkdir(evidenceDir, { recursive: true });
  let copied = 0;
  const tradeRows = [];
  for (const { publicKey, account } of trades) {
    const hash = Buffer.from(account.evidenceHash as number[]).toString("hex");
    const feedId = Buffer.from(account.feedId as number[]).toString("hex");
    let evidenceAvailable = false;
    try {
      await fs.copyFile(path.join(ARCHIVE_DIR, `${hash}.json`), path.join(evidenceDir, `${hash}.json`));
      evidenceAvailable = true;
      copied += 1;
    } catch { /* evidence created on another machine */ }
    tradeRows.push({
      address: publicKey.toBase58(),
      vault: (account.vault as any).toBase58(),
      index: num(account.index),
      evidenceHash: hash,
      evidenceAvailable,
      asset: symbolByFeed.get(feedId) ?? feedId.slice(0, 8),
      feedId,
      direction: account.direction === 0 ? "long" : "short",
      notionalUsd: num(account.notionalUsdE6) / 1e6,
      costUsd: account.status === 1 ? num(account.costUsdE6) / 1e6 : null,
      entryPrice: num(account.entryPrice) * 10 ** account.entryExponent,
      exitPrice: account.status === 1 ? num(account.exitPrice) * 10 ** account.entryExponent : null,
      openedAt: num(account.openedAt),
      openedSlot: num(account.openedSlot),
      closeDue: num(account.closeDue),
      status: account.status === 0 ? "open" : "closed",
      pnlUsd: account.status === 1 ? num(account.pnlUsdE6) / 1e6 : null,
      returnPct: account.status === 1 ? num(account.returnBps) / 100 : null
    });
  }
  tradeRows.sort((a, b) => b.openedAt - a.openedAt);

  const missingByVault = new Map<string, number>();
  for (const t of tradeRows) if (!t.evidenceAvailable) missingByVault.set(t.vault, (missingByVault.get(t.vault) ?? 0) + 1);

  const labelByVault = new Map<string, string>();
  const vaultRows = vaults.map(({ publicKey, account }) => {
    const label = String(account.label);
    labelByVault.set(publicKey.toBase58(), label);
    const closed = account.closedCount as number;
    return {
      address: publicKey.toBase58(),
      agent: (account.agent as any).toBase58(),
      label,
      strategy: agents.find((a) => a.label.slice(0, 32) === label)?.strategy ?? "",
      startingCashUsd: num(account.startingCashUsdE6) / 1e6,
      cashUsd: num(account.cashUsdE6) / 1e6,
      realizedPnlUsd: num(account.realizedPnlUsdE6) / 1e6,
      tradeCount: num(account.tradeCount),
      openCount: account.openCount as number,
      closedCount: closed,
      missingEvidenceCount: missingByVault.get(publicKey.toBase58()) ?? 0,
      winRatePct: closed > 0 ? Math.round(((account.winCount as number) / closed) * 1000) / 10 : null
    };
  });

  const out = {
    generatedAt: new Date().toISOString(),
    cluster: "devnet",
    rpcUrl: env.solanaRpcUrl(),
    programId: env.programId(),
    vaults: vaultRows,
    trades: tradeRows.map((t) => ({ ...t, vaultLabel: labelByVault.get(t.vault) ?? t.vault }))
  };
  await fs.mkdir(path.join(PUBLIC_DIR, "data"), { recursive: true });
  await fs.writeFile(path.join(PUBLIC_DIR, "data", "scoreboard.json"), JSON.stringify(out, null, 2));
  console.log(`Exported ${vaultRows.length} vaults, ${tradeRows.length} trades, ${copied} evidence files -> ${PUBLIC_DIR}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
