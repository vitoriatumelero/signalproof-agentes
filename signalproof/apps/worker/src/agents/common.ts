import type { AgentConfig, AssetConfig } from "../config.js";
import type { SignalProofClient } from "../sdk.js";
import type { Decision, EvidenceManifest, EvidenceSource } from "../types.js";

export const DISCLAIMER =
  "Paper trading on Solana Devnet. Evidence proves what this agent read and when it committed; it does not prove the sources are true or that they caused any price move. Not investment advice.";

export interface AgentRunResult {
  asset: string;
  outcome: "traded" | "no-signal" | "skipped" | "error";
  detail: string;
}

export function buildManifest(args: {
  agent: AgentConfig;
  client: SignalProofClient;
  asset: AssetConfig;
  feedId: string;
  decision: Decision;
  sources: EvidenceSource[];
  calls: string[];
  alexandriaTools?: unknown;
}): EvidenceManifest {
  return {
    schema: "signalproof.agent-evidence.v1",
    agent: {
      id: args.agent.id,
      label: args.agent.label,
      strategy: args.agent.strategy,
      publicKey: args.client.publicKey.toBase58(),
      vault: args.client.vaultPda().toBase58()
    },
    asset: { symbol: args.asset.symbol, name: args.asset.name, feedId: args.feedId },
    decision: args.decision,
    order: { notionalUsd: args.agent.notionalUsd, horizonSecs: args.agent.horizonSecs, executionMode: "paper" },
    sources: args.sources,
    firecrawl: { calls: args.calls, ...(args.alexandriaTools !== undefined ? { alexandriaTools: args.alexandriaTools } : {}) },
    createdAt: new Date().toISOString(),
    disclaimer: DISCLAIMER
  };
}

export async function trade(args: {
  agent: AgentConfig;
  client: SignalProofClient;
  asset: AssetConfig;
  feedId: string;
  manifest: EvidenceManifest;
}): Promise<AgentRunResult> {
  const record = await args.client.executeWithEvidence({
    manifest: args.manifest,
    feedId: args.feedId,
    direction: args.manifest.decision.direction,
    notionalUsd: args.agent.notionalUsd,
    horizonSecs: args.agent.horizonSecs
  });
  console.log(`[trade] ${args.agent.id} ${args.manifest.decision.direction.toUpperCase()} ${args.asset.symbol} $${args.agent.notionalUsd}`);
  console.log(`  evidence=${record.evidenceHashHex} sources=${args.manifest.sources.length}`);
  console.log(`  trade=${record.trade} slot=${record.openedSlot} close_due=${record.closeDue}`);
  console.log(`  tx=${record.signatures.join(",")}`);
  return { asset: args.asset.symbol, outcome: "traded", detail: `${args.manifest.decision.direction} trade #${record.index}` };
}
