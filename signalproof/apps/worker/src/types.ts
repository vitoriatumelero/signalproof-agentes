/** One web page the agent read, stored in full so anyone can re-check it. */
export interface EvidenceSource {
  url: string;
  title: string;
  /** When Firecrawl fetched it (ISO, UTC). */
  fetchedAt: string;
  /** SHA-256 of `markdown` exactly as stored below. */
  contentSha256: string;
  /** Full Markdown returned by Firecrawl. */
  markdown: string;
  /** Structured fields extracted by Firecrawl JSON mode. */
  extracted: Record<string, unknown>;
}

export type Direction = "long" | "short";

export interface Decision {
  direction: Direction;
  /** Strategy-specific score that crossed the threshold. */
  score: number;
  /** Human-readable rule, e.g. "net sentiment >= 1.0 with >= 2 sources". */
  rule: string;
  reasons: string[];
}

export interface EvidenceManifest {
  schema: "signalproof.agent-evidence.v1";
  agent: { id: string; label: string; strategy: string; publicKey: string; vault: string };
  asset: { symbol: string; name: string; feedId: string };
  decision: Decision;
  order: { notionalUsd: number; horizonSecs: number; executionMode: "paper" };
  sources: EvidenceSource[];
  firecrawl: { calls: string[]; alexandriaTools?: unknown };
  createdAt: string;
  disclaimer: string;
}

export interface PythHermesResponse {
  binary?: { data?: string[]; encoding?: string };
  parsed?: Array<{
    id: string;
    price: { price: string; expo: number; publish_time: number; conf: string };
  }>;
}
