// Pure decision rules. No I/O and no third-party imports, so they can be
// unit-tested without Firecrawl, Pyth or Solana. The rule text returned here is
// copied into the evidence manifest so anyone can re-run the decision.
import type { Decision } from "./types.js";

export interface ParsedSourceTime {
  unix: number;
  /** 0 = exact timestamp with timezone, 1 = calendar date only (00:00 UTC). */
  precision: 0 | 1;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_WITH_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Parses an extractor-normalized date: "YYYY-MM-DD" (day precision) or a full
 * ISO datetime with timezone (exact). As a guard against an invented date, the
 * year must also appear in the text exactly as printed on the page.
 */
export function parseSourceTime(iso: string | null | undefined, raw: string | null | undefined): ParsedSourceTime | undefined {
  if (!iso || !raw) return undefined;
  const value = iso.trim();
  let parsed: ParsedSourceTime | undefined;

  const dateOnly = DATE_ONLY.exec(value);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    const ms = Date.UTC(Number(y), Number(m) - 1, Number(d));
    const check = new Date(ms);
    if (check.getUTCFullYear() !== Number(y) || check.getUTCMonth() !== Number(m) - 1 || check.getUTCDate() !== Number(d)) {
      return undefined;
    }
    parsed = { unix: Math.floor(ms / 1000), precision: 1 };
  } else if (DATETIME_WITH_TZ.test(value)) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return undefined;
    parsed = { unix: Math.floor(ms / 1000), precision: 0 };
  } else {
    return undefined;
  }

  if (!raw.includes(value.slice(0, 4))) return undefined;
  return parsed;
}

/** A source is fresh if it was published within `maxAgeHours` and not in the future. */
export function isFresh(source: ParsedSourceTime, nowUnix: number, maxAgeHours: number): boolean {
  // Date-only sources count from the END of their day, to avoid rejecting a post
  // from earlier today just because we only know the date.
  const effective = source.precision === 1 ? source.unix + 86_399 : source.unix;
  const tooOld = nowUnix - effective > maxAgeHours * 3600;
  const inFuture = source.unix > nowUnix;
  return !tooOld && !inFuture;
}

export function normalizeUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = "";
  parsed.search = "";
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${host}${path}`;
}

export function hostOf(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
}

/**
 * Platforms whose terms prohibit scraping (Telegram explicitly; X and Meta
 * platforms restrict automated collection). Never read them.
 */
const BLOCKED_HOSTS = [
  "t.me", "telegram.me", "telegram.org",
  "x.com", "twitter.com",
  "facebook.com", "instagram.com", "threads.net",
  "tiktok.com", "reddit.com", "discord.com", "discord.gg"
];

export function isBlockedSource(url: string): boolean {
  let host: string;
  try { host = hostOf(url); } catch { return true; }
  return BLOCKED_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
}

/** Drops blocked/invalid URLs, keeps one result per domain, preserves order. */
export function pickSources<T extends { url: string }>(results: T[], max: number): T[] {
  const seenHosts = new Set<string>();
  const picked: T[] = [];
  for (const item of results) {
    if (picked.length >= max) break;
    if (!item.url || isBlockedSource(item.url)) continue;
    const host = hostOf(item.url);
    if (seenHosts.has(host)) continue;
    seenHosts.add(host);
    picked.push(item);
  }
  return picked;
}

export type Sentiment = "bullish" | "bearish" | "neutral";

export interface SentimentSignal {
  url: string;
  mentionsAsset: boolean;
  sentiment: Sentiment;
  /** 0..1 as reported by the extractor; clamped here. */
  confidence: number;
}

export interface NewsParams {
  minSources: number;
  scoreThreshold: number;
}

/**
 * Net sentiment = Σ sign(sentiment) × confidence over sources that mention the
 * asset. Trade only with enough independent sources and a strong enough score.
 */
export function decideFromSentiment(signals: SentimentSignal[], params: NewsParams): Decision | undefined {
  const relevant = signals.filter((s) => s.mentionsAsset);
  if (relevant.length < params.minSources) return undefined;
  let score = 0;
  const reasons: string[] = [];
  for (const s of relevant) {
    const confidence = Math.min(1, Math.max(0, Number.isFinite(s.confidence) ? s.confidence : 0));
    const sign = s.sentiment === "bullish" ? 1 : s.sentiment === "bearish" ? -1 : 0;
    score += sign * confidence;
    reasons.push(`${s.sentiment} (${confidence.toFixed(2)}) ${s.url}`);
  }
  score = Math.round(score * 1000) / 1000;
  const rule = `net sentiment >= ${params.scoreThreshold} => long; <= -${params.scoreThreshold} => short; needs >= ${params.minSources} relevant sources`;
  if (score >= params.scoreThreshold) return { direction: "long", score, rule, reasons };
  if (score <= -params.scoreThreshold) return { direction: "short", score, rule, reasons };
  return undefined;
}

export interface TvlParams {
  change7dThresholdPct: number;
}

/** TVL momentum: a 7-day TVL change beyond ±threshold opens a position in that direction. */
export function decideFromTvl(change7dPct: number | null | undefined, params: TvlParams): Decision | undefined {
  if (typeof change7dPct !== "number" || !Number.isFinite(change7dPct)) return undefined;
  const t = params.change7dThresholdPct;
  const rule = `7d TVL change >= +${t}% => long; <= -${t}% => short`;
  const reasons = [`7d TVL change ${change7dPct.toFixed(2)}%`];
  if (change7dPct >= t) return { direction: "long", score: change7dPct, rule, reasons };
  if (change7dPct <= -t) return { direction: "short", score: change7dPct, rule, reasons };
  return undefined;
}

export function usdToE6(usd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) throw new Error(`Invalid USD amount: ${usd}`);
  return BigInt(Math.round(usd * 1_000_000));
}
