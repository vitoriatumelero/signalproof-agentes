import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const ROOT = path.resolve(process.cwd(), "../..");
export const WORKER_DIR = process.cwd();
export const DATA_DIR = path.join(WORKER_DIR, "data");
export const AGENTS_PATH = path.join(ROOT, "config", "agents.json");
export const IDL_PATH = path.join(ROOT, "target", "idl", "signalproof.json");
export const PUBLIC_DIR = path.join(ROOT, "public");

/** Where the TVL agent reads this asset's TVL: one DeFiLlama protocol, or a whole chain. */
export type TvlSource = { kind: "protocol"; slug: string } | { kind: "chain"; chain: string };

export interface AssetConfig {
  symbol: string;
  name: string;
  feedId: string;
  newsQuery: string;
  /** Agent ids that trade this asset. Omitted = every agent. */
  agents?: string[];
  /** Required for assets the TVL agent trades. */
  tvl?: TvlSource;
  /** DeFiLlama page, used only if Alexandria is unavailable. */
  defillamaUrl?: string;
}

export type Strategy = "news-sentiment" | "tvl-momentum";

export interface AgentConfig {
  id: string;
  label: string;
  strategy: Strategy;
  keypairPath: string;
  startingCashUsd: number;
  notionalUsd: number;
  horizonSecs: number;
  params: Record<string, number>;
}

export interface AgentsFile {
  assets: AssetConfig[];
  agents: AgentConfig[];
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export const env = {
  firecrawlApiKey: () => required("FIRECRAWL_API_KEY"),
  pythApiKey: () => process.env.PYTH_API_KEY ?? "",
  hermesUrl: () => process.env.PYTH_HERMES_URL ?? "https://hermes.pyth.network",
  solanaRpcUrl: () => process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com",
  /** Pays for vault creation and permissionless closes. */
  operatorKeypairPath: () => expandHome(required("OPERATOR_KEYPAIR_PATH")),
  programId: () => required("PROGRAM_ID"),
  closeWindowSecs: () => 15, // Must match CLOSE_WINDOW_SECS in the Anchor program.
  archiveMode: () => process.env.ARCHIVE_MODE ?? "local",
};

export function expandHome(value: string): string {
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

export function loadAgentsFile(): AgentsFile {
  const file = JSON.parse(fs.readFileSync(AGENTS_PATH, "utf8")) as AgentsFile;
  if (!Array.isArray(file.assets) || file.assets.length === 0) throw new Error("config/agents.json has no assets");
  if (!Array.isArray(file.agents) || file.agents.length === 0) throw new Error("config/agents.json has no agents");
  for (const asset of file.assets) {
    const tvlAgents = file.agents.filter((a) => a.strategy === "tvl-momentum" && (!asset.agents || asset.agents.includes(a.id)));
    if (tvlAgents.length > 0 && !asset.tvl) throw new Error(`${asset.symbol}: traded by a TVL agent but has no "tvl" source`);
  }
  for (const agent of file.agents) {
    if (agent.strategy !== "news-sentiment" && agent.strategy !== "tvl-momentum") {
      throw new Error(`${agent.id}: unknown strategy ${agent.strategy}`);
    }
    if (agent.horizonSecs < 15 * 60 || agent.horizonSecs > 7 * 86_400) {
      throw new Error(`${agent.id}: horizonSecs must be between 900 and 604800 (program limits)`);
    }
  }
  return file;
}

export function normalizeFeedId(id: string): string {
  return id.trim().replace(/^0x/i, "").toLowerCase();
}

export function assertFeedId(id: string, label: string): string {
  const normalized = normalizeFeedId(id);
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new Error(`${label} feedId must be a confirmed 32-byte hex ID. Run: npm run check-feeds`);
  }
  return normalized;
}
