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

export interface TvlReading {
  change7dPct: number;
  change1dPct: number | null;
  tvlUsd: number | null;
  /** How the value was obtained, copied into the evidence. */
  method: string;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function findKey(data: unknown, pattern: RegExp, depth = 0): number | undefined {
  if (depth > 6 || data === null || typeof data !== "object") return undefined;
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (pattern.test(key) && isNum(value)) return value;
  }
  for (const value of Object.values(data as Record<string, unknown>)) {
    const found = findKey(value, pattern, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

interface TvlPoint { date: number; tvl: number }

function toUnix(value: unknown): number | undefined {
  if (isNum(value)) return value > 1e12 ? Math.floor(value / 1000) : value;
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isFinite(n) && value.trim() !== "") return toUnix(n);
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
  }
  return undefined;
}

/** Longest array of {date, totalLiquidityUSD|tvl} points anywhere in the data. */
function findTvlSeries(data: unknown, depth = 0): TvlPoint[] {
  if (depth > 6 || data === null || typeof data !== "object") return [];
  let best: TvlPoint[] = [];
  if (Array.isArray(data)) {
    const points = data
      .map((p) => {
        if (!p || typeof p !== "object") return undefined;
        const o = p as Record<string, unknown>;
        const date = toUnix(o.date ?? o.timestamp);
        const tvl = o.totalLiquidityUSD ?? o.tvl_usd ?? o.tvl ?? o.tvlUsd;
        return date !== undefined && isNum(tvl) ? { date, tvl } : undefined;
      })
      .filter((p): p is TvlPoint => p !== undefined);
    if (points.length >= 2) best = points;
  }
  for (const value of Object.values(data as Record<string, unknown>)) {
    const series = findTvlSeries(value, depth + 1);
    if (series.length > best.length) best = series;
  }
  return best;
}

/**
 * Reads the 7-day TVL change from a structured DeFiLlama response. Uses a
 * reported `change_7d` when present; otherwise computes it from a daily TVL
 * series, requiring a point within 2 days of "7 days before the last point".
 */
export function tvlFromData(data: unknown): TvlReading | undefined {
  const reported7d = findKey(data, /^change_?7d$/i);
  if (reported7d !== undefined) {
    return {
      change7dPct: reported7d,
      change1dPct: findKey(data, /^change_?1d$/i) ?? null,
      tvlUsd: findKey(data, /^tvl(_?usd)?$/i) ?? null,
      method: "reported change_7d"
    };
  }
  const series = [...findTvlSeries(data)].sort((a, b) => a.date - b.date);
  const last = series[series.length - 1];
  if (!last || last.tvl <= 0) return undefined;
  const target = last.date - 7 * 86_400;
  let base: TvlPoint | undefined;
  for (const p of series) {
    if (p.date <= last.date - 86_400 && (!base || Math.abs(p.date - target) < Math.abs(base.date - target))) base = p;
  }
  if (!base || base.tvl <= 0 || Math.abs(base.date - target) > 2 * 86_400) return undefined;
  const change = Math.round(((last.tvl / base.tvl - 1) * 100) * 100) / 100;
  return {
    change7dPct: change,
    change1dPct: null,
    tvlUsd: last.tvl,
    method: `computed from TVL series: ${new Date(base.date * 1000).toISOString().slice(0, 10)} -> ${new Date(last.date * 1000).toISOString().slice(0, 10)}`
  };
}

/**
 * Builds the options for an Alexandria call: keeps the tool's suggested
 * options and fills a required slug/protocol/name/id field with `slug`.
 * Returns undefined if a required option would stay empty.
 */
export function alexandriaOptions(
  tool: { options?: Array<{ name: string; required?: boolean }>; next?: { options?: Record<string, unknown> } },
  slug: string
): Record<string, unknown> | undefined {
  const declared = new Set((tool.options ?? []).map((o) => o.name));
  const suggested = Object.entries(tool.next?.options ?? {}).filter(([name]) => declared.size === 0 || declared.has(name));
  const options: Record<string, unknown> = Object.fromEntries(suggested);
  for (const opt of tool.options ?? []) {
    if (options[opt.name] !== undefined) continue;
    if (/slug|protocol|name|^id$/i.test(opt.name)) options[opt.name] = slug;
    else if (opt.required) return undefined;
  }
  return options;
}

export function defillamaSlug(url: string): string | undefined {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    return parts[0] === "protocol" && parts[1] ? parts[1] : undefined;
  } catch {
    return undefined;
  }
}

export function usdToE6(usd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) throw new Error(`Invalid USD amount: ${usd}`);
  return BigInt(Math.round(usd * 1_000_000));
}
