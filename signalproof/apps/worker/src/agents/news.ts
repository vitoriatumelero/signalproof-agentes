// News Sentiment Agent: Firecrawl Search (news + Alexandria) finds recent
// coverage, Firecrawl JSON extraction scores each article, a fixed rule decides.
import type { AgentConfig, AssetConfig } from "../config.js";
import { scrapeAsEvidence, searchNewsAndAlexandria } from "../firecrawl.js";
import { decideFromSentiment, isFresh, parseSourceTime, pickSources, type Sentiment, type SentimentSignal } from "../rules.js";
import type { SignalProofClient } from "../sdk.js";
import type { EvidenceSource } from "../types.js";
import { buildManifest, trade, type AgentRunResult } from "./common.js";

const schema = {
  type: "object",
  properties: {
    mentions_asset: { type: "boolean" },
    published_at_raw: { type: ["string", "null"] },
    published_at_iso: { type: ["string", "null"] },
    sentiment: { type: "string", enum: ["bullish", "bearish", "neutral"] },
    confidence: { type: "number" },
    key_claim: { type: "string" },
    supporting_quote: { type: "string" }
  },
  required: ["mentions_asset", "published_at_raw", "published_at_iso", "sentiment", "confidence", "key_claim", "supporting_quote"],
  additionalProperties: false
};

function prompt(asset: AssetConfig): string {
  return [
    `You are assessing one article for the crypto asset ${asset.name} (${asset.symbol}) on Solana.`,
    `mentions_asset: true only if the article is substantially about ${asset.name} or ${asset.symbol}, not a passing mention.`,
    `sentiment: the article's likely short-term price implication for ${asset.symbol}: "bullish", "bearish" or "neutral". Use "neutral" when unclear.`,
    `confidence: 0 to 1, how clearly the article supports that sentiment.`,
    `published_at_raw: the publication date/time exactly as printed, or null. published_at_iso: "YYYY-MM-DD" if only a date (or a time without timezone) is printed; a full ISO 8601 datetime with offset if time and timezone are printed; null if no date is printed. Never guess.`,
    `key_claim: one sentence summarizing the article's main factual claim. supporting_quote: a short exact quote from the article.`
  ].join(" ");
}

export async function runNewsAgent(agent: AgentConfig, asset: AssetConfig, feedId: string, client: SignalProofClient): Promise<AgentRunResult> {
  const maxSources = agent.params.maxSources ?? 3;
  const maxAgeHours = agent.params.maxSourceAgeHours ?? 72;
  const calls: string[] = [];

  const search = await searchNewsAndAlexandria(asset.newsQuery, 10);
  calls.push("firecrawl.search(news+alexandria, last week)");
  const hits = pickSources(search.web, maxSources);
  if (hits.length === 0) return { asset: asset.symbol, outcome: "no-signal", detail: "no usable search results" };

  const sources: EvidenceSource[] = [];
  const signals: SentimentSignal[] = [];
  const now = Math.floor(Date.now() / 1000);
  for (const hit of hits) {
    try {
      const source = await scrapeAsEvidence(hit.url, schema, prompt(asset), hit.title);
      calls.push("firecrawl.scrape(markdown+json)");
      const x = source.extracted as Record<string, any>;
      const time = parseSourceTime(x.published_at_iso, x.published_at_raw);
      const fresh = time !== undefined && isFresh(time, now, maxAgeHours);
      // Undated or stale articles stay in the evidence (transparency) but do not vote.
      source.extracted = { ...x, counted_in_decision: fresh && x.mentions_asset === true, excluded_reason: !time ? "no parseable date" : !fresh ? `older than ${maxAgeHours}h or future-dated` : null };
      sources.push(source);
      signals.push({
        url: hit.url,
        mentionsAsset: fresh && x.mentions_asset === true,
        sentiment: (["bullish", "bearish", "neutral"].includes(x.sentiment) ? x.sentiment : "neutral") as Sentiment,
        confidence: Number(x.confidence)
      });
    } catch (error) {
      console.warn(`[news] scrape failed ${hit.url}: ${(error as Error).message}`);
    }
  }

  const decision = decideFromSentiment(signals, {
    minSources: agent.params.minSources ?? 2,
    scoreThreshold: agent.params.scoreThreshold ?? 1
  });
  const summary = sources
    .map((src, i) => {
      const x = src.extracted as Record<string, any>;
      const why = x.counted_in_decision ? "" : `(excluded: ${x.excluded_reason ?? "does not mention asset"})`;
      return `${signals[i]?.sentiment ?? "?"}${why}`;
    })
    .join(", ");
  if (!decision) return { asset: asset.symbol, outcome: "no-signal", detail: `signals: ${summary || "none"}` };

  const manifest = buildManifest({ agent, client, asset, feedId, decision, sources, calls, alexandriaTools: search.tools });
  return trade({ agent, client, asset, feedId, manifest });
}
