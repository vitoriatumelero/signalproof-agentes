// TVL Momentum Agent: Firecrawl reads the protocol's DeFiLlama page, JSON
// extraction pulls the 7-day TVL change, a fixed threshold decides.
import type { AgentConfig, AssetConfig } from "../config.js";
import { scrapeAsEvidence } from "../firecrawl.js";
import { decideFromTvl } from "../rules.js";
import type { SignalProofClient } from "../sdk.js";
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

export async function runTvlAgent(agent: AgentConfig, asset: AssetConfig, feedId: string, client: SignalProofClient): Promise<AgentRunResult> {
  const source = await scrapeAsEvidence(asset.defillamaUrl, schema, prompt(asset), `${asset.name} on DeFiLlama`);
  const x = source.extracted as Record<string, any>;
  const change7d = typeof x.change_7d_pct === "number" ? x.change_7d_pct : null;
  const decision = decideFromTvl(change7d, { change7dThresholdPct: agent.params.change7dThresholdPct ?? 5 });
  if (!decision) return { asset: asset.symbol, outcome: "no-signal", detail: `7d TVL change: ${change7d ?? "not shown"}` };

  const manifest = buildManifest({ agent, client, asset, feedId, decision, sources: [source], calls: ["firecrawl.scrape(markdown+json)"] });
  return trade({ agent, client, asset, feedId, manifest });
}
