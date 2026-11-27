// Verifies archived evidence against the chain.
//
//   npm run verify                  -> every trade of the program: file hash == on-chain
//                                      evidence_hash, and each source's Markdown hash
//   npm run verify -- <file.json>   -> just print a file's SHA-256 (for outsiders)
import fs from "node:fs/promises";
import path from "node:path";
import { ARCHIVE_DIR, sha256 } from "./archive.js";
import { env } from "./config.js";
import { SignalProofClient } from "./sdk.js";
import type { EvidenceManifest } from "./types.js";

async function main(): Promise<void> {
  const fileArg = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
  if (fileArg) {
    console.log(`${sha256(await fs.readFile(fileArg)).toString("hex")}  ${fileArg}`);
    return;
  }

  const client = await SignalProofClient.connect(env.operatorKeypairPath());
  const trades = await client.allTrades();
  let failures = 0;

  for (const { publicKey, account } of trades) {
    const onChainHash = Buffer.from(account.evidenceHash as number[]).toString("hex");
    const filePath = path.join(ARCHIVE_DIR, `${onChainHash}.json`);
    const problems: string[] = [];
    try {
      const bytes = await fs.readFile(filePath);
      const fileHash = sha256(bytes).toString("hex");
      if (fileHash !== onChainHash) problems.push(`file hash ${fileHash} != on-chain ${onChainHash}`);
      const manifest = JSON.parse(bytes.toString("utf8")) as EvidenceManifest;
      for (const source of manifest.sources) {
        const contentHash = sha256(Buffer.from(source.markdown, "utf8")).toString("hex");
        if (contentHash !== source.contentSha256) problems.push(`source content hash mismatch: ${source.url}`);
      }
      const feed = Buffer.from(account.feedId as number[]).toString("hex");
      if (manifest.asset.feedId !== feed) problems.push("manifest feedId differs from on-chain feed_id");
      const direction = account.direction === 0 ? "long" : "short";
      if (manifest.decision.direction !== direction) problems.push("manifest direction differs from on-chain direction");
    } catch (error) {
      problems.push(`archive file not available locally: ${(error as Error).message}`);
    }
    if (problems.length === 0) {
      console.log(`[ok] ${publicKey.toBase58()} #${account.index} ${onChainHash}`);
    } else {
      failures += 1;
      console.error(`[FAIL] ${publicKey.toBase58()} #${account.index}\n  - ${problems.join("\n  - ")}`);
    }
  }
  console.log(`\nVerified ${trades.length - failures}/${trades.length} trades.`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
