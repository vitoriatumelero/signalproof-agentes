import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, env } from "./config.js";
import type { EvidenceManifest } from "./types.js";

export const ARCHIVE_DIR = path.join(DATA_DIR, "archive");

export interface ArchivedEvidence {
  sha256: Buffer;
  sha256Hex: string;
  archiveRef: string;
  filePath: string;
}

export function sha256(bytes: Buffer): Buffer {
  return crypto.createHash("sha256").update(bytes).digest();
}

/** Serializes the manifest once; these exact bytes are both hashed and stored. */
export function manifestBytes(manifest: EvidenceManifest): Buffer {
  return Buffer.from(JSON.stringify(manifest), "utf8");
}

/**
 * Development-only adapter. Replace with an Irys upload adapter before claiming
 * permanent archival. The on-chain program stores the returned reference, not
 * the evidence body.
 *
 * Invariant: sha256(file contents) === evidence_hash on-chain. Anyone verifying
 * an event downloads the file and hashes it as-is, so the stored bytes must be
 * exactly the hashed bytes (no trailing newline, no re-formatting).
 */
export async function archiveEvidence(manifest: EvidenceManifest): Promise<ArchivedEvidence> {
  const mode = env.archiveMode();
  if (mode !== "local") {
    throw new Error(`ARCHIVE_MODE=${mode} is not implemented in this scaffold. Use local for Devnet or add an Irys adapter.`);
  }

  const bytes = manifestBytes(manifest);
  const digest = sha256(bytes);
  const sha256Hex = digest.toString("hex");
  await fs.mkdir(ARCHIVE_DIR, { recursive: true });
  const filePath = path.join(ARCHIVE_DIR, `${sha256Hex}.json`);
  await fs.writeFile(filePath, bytes, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });

  return { sha256: digest, sha256Hex, archiveRef: `local:${sha256Hex}`, filePath };
}
