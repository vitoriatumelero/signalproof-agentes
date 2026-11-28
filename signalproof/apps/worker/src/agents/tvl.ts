// TVL Momentum Agent: reads TVL from DeFiLlama through Firecrawl Alexandria
// (structured provider data): one protocol (`crypto/protocol`, by slug) or a
// whole chain (`crypto/chain_tvl_history`), as set in the asset's `tvl` source.
// If Alexandria is unavailable, it falls back to scraping the DeFiLlama page
// with JSON extraction. The path used is recorded in the evidence. A fixed
// 7-day threshold decides.
import crypto from "node:crypto";
import type { AgentConfig, AssetConfig, TvlSource } from "../config.js";
import { alexandriaToolContract, findAlexandriaTools, runAlexandria, scrapeAsEvidence, type AlexandriaTool } from "../firecrawl.js";
import { alexandriaOptions, decideFromTvl, tvlFromData } from "../rules.js";
import type { SignalProofClient } from "../sdk.js";
import type { EvidenceSource } from "../types.js";
import { buildManifest, trade, type AgentRunResult } from "./common.js";

const schema = {
  type: "object",
  properties: {
    protocol_name: { type: "string" },
    tvl_usd: { type: ["number", "null"] },
    change_1d_pct: { type: ["number", "null"] },
    change_7d_pct: { type: ["number", "null"] },
    supporting_quote: { type: "string" }
  },
  required: ["protocol_name", "tvl_usd", "change_1d_pct", "change_7d_pct", "supporting_quote"],
  additionalProperties: false
};

function prompt(asset: AssetConfig): string {
  return [
    `This is the DeFiLlama page for ${asset.name}.`,
    `Extract the current total value locked in USD (tvl_usd) and the 1-day and 7-day TVL change percentages exactly as shown on the page, as numbers (e.g. -3.2 for "-3.2%").`,
    `If a value is not printed on the page, return null. Never compute or estimate a value that is not shown.`,
    `supporting_quote: the exact text on the page where the 7-day change appears, or an empty string.`
  ].join(" ");
}

interface Reading {
  source: EvidenceSource;
  change7d: number | null;
  calls: string[];
  alexandria: Record<string, unknown>;
}

/** Capability that serves each kind of TVL source. */
const CAPABILITY: Record<TvlSource["kind"], RegExp> = {
  protocol: /(^|\/)protocol$/,
  chain: /(^|\/)chain_tvl_history$/
};

/** One catalogue search per run; one contract lookup per capability. */
let searchOnce: Promise<AlexandriaTool[]> | undefined;
const contracts = new Map<string, Promise<AlexandriaTool | undefined>>();

async function defillamaTool(kind: TvlSource["kind"]): Promise<AlexandriaTool | string> {
  searchOnce ??= findAlexandriaTools("DeFiLlama protocol and chain TVL history", 10);
  const tools = await searchOnce;
  const found = tools.find((t) => /llama/i.test(t.provider) && CAPABILITY[kind].test(t.capability));
  if (!found) return `no DeFiLlama ${kind} TVL tool in Alexandria (found: ${tools.map((t) => `${t.provider}/${t.capability}`).join(", ") || "none"})`;
  const key = `${found.provider}/${found.capability}`;
  if (!contracts.has(key)) contracts.set(key, alexandriaToolContract(found.provider, found.capability));
  // Search results are compact; the full contract carries the option names.
  return (await contracts.get(key)) ?? found;
}

/** Options for the call: the source's identifier plus a short daily history. */
function optionsFor(tool: AlexandriaTool, source: TvlSource): Record<string, unknown> | undefined {
  const declared = new Set((tool.options ?? []).map((o) => o.name));
  if (source.kind === "protocol") {
    const options = alexandriaOptions(tool, source.slug);
    if (!options) return undefined;
    if (declared.has("history_limit")) options.history_limit = 14;
    if (declared.has("token_limit")) options.token_limit = 0;
    return options;
  }
  if (!declared.has("chain")) return undefined;
  return { chain: source.chain, ...(declared.has("limit") ? { limit: 14 } : {}) };
}

async function readViaAlexandria(asset: AssetConfig, source: TvlSource): Promise<Reading | string> {
  const tool = await defillamaTool(source.kind);
  if (typeof tool === "string") return tool;
  const options = optionsFor(tool, source);
  if (!options) return `cannot fill the options of ${tool.provider}/${tool.capability}`;

  const result = await runAlexandria({ provider: tool.provider, capability: tool.capability, options });
  const reading = tvlFromData(result.data);
  if (!reading) return `${tool.provider}/${tool.capability} returned no usable 7d TVL change`;

  const body = JSON.stringify(result.data, null, 2);
  const evidence: EvidenceSource = {
    url: `alexandria:${result.provider}/${result.capability}`,
    title: `${asset.name} TVL via Alexandria (${result.provider})`,
    fetchedAt: new Date().toISOString(),
    contentSha256: crypto.createHash("sha256").update(body, "utf8").digest("hex"),
    markdown: body,
    extracted: {
      data_path: "alexandria",
      provider: result.provider,
      capability: result.capability,
      options,
      provider_recorded_at: result.recordedAt ?? null,
      tvl_usd: reading.tvlUsd,
      change_1d_pct: reading.change1dPct,
      change_7d_pct: reading.change7dPct,
      method: reading.method
    }
  };
  return {
    source: evidence,
    change7d: reading.change7dPct,
    calls: ["firecrawl.search(alexandria)", `firecrawl.scrape(alexandria:${result.provider}/${result.capability})`],
    alexandria: { provider: result.provider, capability: result.capability, options, creditsCost: result.creditsCost ?? null }
  };
}

async function readViaPage(asset: AssetConfig, fallbackReason: string): Promise<Reading | string> {
  if (!asset.defillamaUrl) return `Alexandria unavailable (${fallbackReason}) and no defillamaUrl to fall back to`;
  const source = await scrapeAsEvidence(asset.defillamaUrl, schema, prompt(asset), `${asset.name} on DeFiLlama`);
  const x = source.extracted as Record<string, any>;
  source.extracted = { ...x, data_path: "web-scrape", alexandria_fallback_reason: fallbackReason };
  return {
    source,
    change7d: typeof x.change_7d_pct === "number" ? x.change_7d_pct : null,
    calls: ["firecrawl.scrape(markdown+json)"],
    alexandria: { used: false, reason: fallbackReason }
  };
}

export async function runTvlAgent(agent: AgentConfig, asset: AssetConfig, feedId: string, client: SignalProofClient): Promise<AgentRunResult> {
  if (!asset.tvl) return { asset: asset.symbol, outcome: "skipped", detail: "no tvl source configured" };
  let reading: Reading | string;
  try {
    const viaAlexandria = await readViaAlexandria(asset, asset.tvl);
    reading = typeof viaAlexandria === "string" ? await readViaPage(asset, viaAlexandria) : viaAlexandria;
  } catch (error) {
    reading = await readViaPage(asset, `Alexandria error: ${(error as Error).message}`);
  }
  if (typeof reading === "string") return { asset: asset.symbol, outcome: "no-signal", detail: reading };

  const path = String(reading.source.extracted.data_path);
  const why = reading.source.extracted.alexandria_fallback_reason;
  console.log(`[tvl] ${asset.symbol} data_path=${path} change7d=${reading.change7d ?? "n/a"}${why ? ` (fallback: ${why})` : ""}`);

  const decision = decideFromTvl(reading.change7d, { change7dThresholdPct: agent.params.change7dThresholdPct ?? 5 });
  if (!decision) return { asset: asset.symbol, outcome: "no-signal", detail: `7d TVL change: ${reading.change7d ?? "not shown"} (${path})` };
  decision.reasons.push(`data path: ${path}`);

  const manifest = buildManifest({ agent, client, asset, feedId, decision, sources: [reading.source], calls: reading.calls, alexandriaTools: reading.alexandria });
  return trade({ agent, client, asset, feedId, manifest });
}
