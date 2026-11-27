// TVL Momentum Agent: reads the protocol's TVL from DeFiLlama through Firecrawl
// Alexandria (structured provider data). If Alexandria has no usable DeFiLlama
// tool, it falls back to scraping the DeFiLlama page with JSON extraction. The
// path used is recorded in the evidence. A fixed 7-day threshold decides.
import crypto from "node:crypto";
import type { AgentConfig, AssetConfig } from "../config.js";
import { alexandriaToolContract, findAlexandriaTools, runAlexandria, scrapeAsEvidence, type AlexandriaTool } from "../firecrawl.js";
import { alexandriaOptions, decideFromTvl, defillamaSlug, tvlFromData } from "../rules.js";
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

/** Discovers the DeFiLlama protocol tool once per run (same for every asset). */
let toolLookup: Promise<AlexandriaTool | string> | undefined;
function defillamaTool(): Promise<AlexandriaTool | string> {
  toolLookup ??= (async () => {
    const tools = await findAlexandriaTools("DeFiLlama protocol TVL history");
    const llama = tools.filter((t) => /llama/i.test(t.provider));
    // Prefer the single-protocol capability (details + TVL history by slug).
    const found = llama.find((t) => /(^|\/)protocol$/.test(t.capability)) ?? llama[0];
    if (!found) return `no DeFiLlama tool in Alexandria (found: ${tools.map((t) => `${t.provider}/${t.capability}`).join(", ") || "none"})`;
    // Search results are compact; the full contract carries the option names.
    return (await alexandriaToolContract(found.provider, found.capability)) ?? found;
  })();
  return toolLookup;
}

async function readViaAlexandria(asset: AssetConfig): Promise<Reading | string> {
  const slug = defillamaSlug(asset.defillamaUrl);
  if (!slug) return "no DeFiLlama slug in defillamaUrl";
  const tool = await defillamaTool();
  if (typeof tool === "string") return tool;
  const options = alexandriaOptions(tool, slug);
  if (!options) return `cannot fill required options of ${tool.provider}/${tool.capability}`;
  const optionNames = new Set((tool.options ?? []).map((o) => o.name));
  // Enough daily points for a 7-day change, and no token breakdown, to keep the evidence small.
  if (optionNames.has("history_limit")) options.history_limit = 14;
  if (optionNames.has("token_limit")) options.token_limit = 0;

  const result = await runAlexandria({ provider: tool.provider, capability: tool.capability, options });
  const reading = tvlFromData(result.data);
  if (!reading) return `${tool.provider}/${tool.capability} returned no usable 7d TVL change`;

  const body = JSON.stringify(result.data, null, 2);
  const source: EvidenceSource = {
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
    source,
    change7d: reading.change7dPct,
    calls: ["firecrawl.search(alexandria)", `firecrawl.scrape(alexandria:${result.provider}/${result.capability})`],
    alexandria: { provider: result.provider, capability: result.capability, options, creditsCost: result.creditsCost ?? null }
  };
}

async function readViaPage(asset: AssetConfig, fallbackReason: string): Promise<Reading> {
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
  let reading: Reading;
  try {
    const viaAlexandria = await readViaAlexandria(asset);
    reading = typeof viaAlexandria === "string" ? await readViaPage(asset, viaAlexandria) : viaAlexandria;
  } catch (error) {
    reading = await readViaPage(asset, `Alexandria error: ${(error as Error).message}`);
  }
  const path = String(reading.source.extracted.data_path);
  const why = reading.source.extracted.alexandria_fallback_reason;
  console.log(`[tvl] ${asset.symbol} data_path=${path} change7d=${reading.change7d ?? "n/a"}${why ? ` (fallback: ${why})` : ""}`);

  const decision = decideFromTvl(reading.change7d, { change7dThresholdPct: agent.params.change7dThresholdPct ?? 5 });
  if (!decision) return { asset: asset.symbol, outcome: "no-signal", detail: `7d TVL change: ${reading.change7d ?? "not shown"} (${path})` };
  decision.reasons.push(`data path: ${path}`);

  const manifest = buildManifest({ agent, client, asset, feedId, decision, sources: [reading.source], calls: reading.calls, alexandriaTools: reading.alexandria });
  return trade({ agent, client, asset, feedId, manifest });
}
