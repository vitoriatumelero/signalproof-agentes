// TVL Momentum Agent: reads the protocol's TVL from DeFiLlama through Firecrawl
// Alexandria (structured provider data). If Alexandria has no usable DeFiLlama
// tool, it falls back to scraping the DeFiLlama page with JSON extraction. The
// path used is recorded in the evidence. A fixed 7-day threshold decides.
import crypto from "node:crypto";
import type { AgentConfig, AssetConfig } from "../config.js";
import { findAlexandriaTools, runAlexandria, scrapeAsEvidence } from "../firecrawl.js";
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

async function readViaAlexandria(asset: AssetConfig): Promise<Reading | string> {
  const slug = defillamaSlug(asset.defillamaUrl);
  if (!slug) return "no DeFiLlama slug in defillamaUrl";
  const tools = await findAlexandriaTools(`DeFiLlama protocol TVL history ${asset.name}`);
  const tool = tools.find((t) => /llama/i.test(t.provider));
  if (!tool) return `no DeFiLlama tool in Alexandria (found: ${tools.map((t) => `${t.provider}/${t.capability}`).join(", ") || "none"})`;
  const options = alexandriaOptions(tool, slug);
  if (!options) return `cannot fill required options of ${tool.provider}/${tool.capability}`;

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
  console.log(`[tvl] ${asset.symbol} data_path=${path} change7d=${reading.change7d ?? "n/a"}`);

  const decision = decideFromTvl(reading.change7d, { change7dThresholdPct: agent.params.change7dThresholdPct ?? 5 });
  if (!decision) return { asset: asset.symbol, outcome: "no-signal", detail: `7d TVL change: ${reading.change7d ?? "not shown"} (${path})` };
  decision.reasons.push(`data path: ${path}`);

  const manifest = buildManifest({ agent, client, asset, feedId, decision, sources: [reading.source], calls: reading.calls, alexandriaTools: reading.alexandria });
  return trade({ agent, client, asset, feedId, manifest });
}
