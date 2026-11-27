import { test } from "node:test";
import assert from "node:assert/strict";
import {
  alexandriaOptions, decideFromSentiment, decideFromTvl, defillamaSlug, isBlockedSource, isFresh, normalizeUrl,
  parseSourceTime, pickSources, tvlFromData, usdToE6
} from "./rules.js";

test("date-only source parses with day precision", () => {
  assert.deepEqual(parseSourceTime("2026-11-27", "Nov 27, 2026"), { unix: Date.UTC(2026, 10, 27) / 1000, precision: 1 });
});

test("datetime with timezone parses exactly; without timezone is rejected", () => {
  assert.deepEqual(parseSourceTime("2026-11-27T14:05:00-03:00", "27/11/2026 14:05 BRT"), { unix: Date.parse("2026-11-27T17:05:00Z") / 1000, precision: 0 });
  assert.equal(parseSourceTime("2026-11-27T14:05:00", "Nov 27, 2026 2:05 PM"), undefined);
});

test("impossible dates, missing values and unprinted years are rejected", () => {
  assert.equal(parseSourceTime("2026-02-31", "Feb 31, 2026"), undefined);
  assert.equal(parseSourceTime(null, "Nov 27, 2026"), undefined);
  assert.equal(parseSourceTime("2026-11-27", "Posted yesterday"), undefined);
});

test("freshness: date-only counts from the end of its day", () => {
  const now = Date.parse("2026-11-27T20:00:00Z") / 1000;
  assert.equal(isFresh({ unix: Date.UTC(2026, 10, 27) / 1000, precision: 1 }, now, 1), true);
  assert.equal(isFresh({ unix: Date.UTC(2026, 10, 20) / 1000, precision: 1 }, now, 72), false);
  assert.equal(isFresh({ unix: now + 3600, precision: 0 }, now, 72), false);
});

test("social platforms are blocked, including subdomains", () => {
  assert.equal(isBlockedSource("https://t.me/s/raydium"), true);
  assert.equal(isBlockedSource("https://mobile.twitter.com/x/status/1"), true);
  assert.equal(isBlockedSource("https://www.reddit.com/r/solana"), true);
  assert.equal(isBlockedSource("https://blog.orca.so/post"), false);
  assert.equal(isBlockedSource("not a url"), true);
});

test("pickSources keeps one result per domain and skips blocked ones", () => {
  const picked = pickSources([
    { url: "https://x.com/a" },
    { url: "https://news.example.com/1" },
    { url: "https://www.news.example.com/2" },
    { url: "https://other.example.org/3" },
    { url: "https://third.example.net/4" }
  ], 2);
  assert.deepEqual(picked.map((p) => p.url), ["https://news.example.com/1", "https://other.example.org/3"]);
});

test("news decision needs enough relevant sources", () => {
  const params = { minSources: 2, scoreThreshold: 1 };
  assert.equal(decideFromSentiment([
    { url: "a", mentionsAsset: true, sentiment: "bullish", confidence: 0.9 },
    { url: "b", mentionsAsset: false, sentiment: "bullish", confidence: 0.9 }
  ], params), undefined);
});

test("news decision goes long/short past the threshold and clamps confidence", () => {
  const params = { minSources: 2, scoreThreshold: 1 };
  const long = decideFromSentiment([
    { url: "a", mentionsAsset: true, sentiment: "bullish", confidence: 0.7 },
    { url: "b", mentionsAsset: true, sentiment: "bullish", confidence: 5 }
  ], params);
  assert.equal(long?.direction, "long");
  assert.equal(long?.score, 1.7);
  const short = decideFromSentiment([
    { url: "a", mentionsAsset: true, sentiment: "bearish", confidence: 0.6 },
    { url: "b", mentionsAsset: true, sentiment: "bearish", confidence: 0.5 }
  ], params);
  assert.equal(short?.direction, "short");
  const none = decideFromSentiment([
    { url: "a", mentionsAsset: true, sentiment: "bullish", confidence: 0.9 },
    { url: "b", mentionsAsset: true, sentiment: "bearish", confidence: 0.8 }
  ], params);
  assert.equal(none, undefined);
});

test("TVL decision uses the 7d threshold in both directions", () => {
  const params = { change7dThresholdPct: 5 };
  assert.equal(decideFromTvl(6.2, params)?.direction, "long");
  assert.equal(decideFromTvl(-5, params)?.direction, "short");
  assert.equal(decideFromTvl(3, params), undefined);
  assert.equal(decideFromTvl(null, params), undefined);
  assert.equal(decideFromTvl(Number.NaN, params), undefined);
});

test("normalizeUrl strips www, query, fragment and trailing slash", () => {
  assert.equal(normalizeUrl("https://www.Example.com/a/b/?utm=1#x"), "https://example.com/a/b");
});

test("usdToE6 converts and rejects invalid amounts", () => {
  assert.equal(usdToE6(1000), 1_000_000_000n);
  assert.equal(usdToE6(0.5), 500_000n);
  assert.throws(() => usdToE6(0));
});

test("tvlFromData prefers a reported change_7d", () => {
  const r = tvlFromData({ name: "Jito", tvl: 2_000_000, change_1d: -0.4, change_7d: 6.25 });
  assert.equal(r?.change7dPct, 6.25);
  assert.equal(r?.change1dPct, -0.4);
  assert.equal(r?.method, "reported change_7d");
});

test("tvlFromData computes 7d change from a daily series", () => {
  const day = 86_400;
  const last = 1_764_201_600; // 2025-11-27
  const tvl = Array.from({ length: 10 }, (_, i) => ({ date: last - (9 - i) * day, totalLiquidityUSD: i === 9 ? 110 : 100 }));
  const r = tvlFromData({ data: { tvl } });
  assert.equal(r?.change7dPct, 10);
  assert.equal(r?.tvlUsd, 110);
});

test("tvlFromData rejects series without a point near 7 days back", () => {
  const last = 1_764_201_600;
  assert.equal(tvlFromData({ tvl: [{ date: last - 20 * 86_400, tvl: 100 }, { date: last, tvl: 120 }] }), undefined);
  assert.equal(tvlFromData({ nothing: true }), undefined);
});

test("alexandriaOptions fills the slug and refuses unknown required options", () => {
  assert.deepEqual(alexandriaOptions({ options: [{ name: "protocol", required: true }] }, "jito"), { protocol: "jito" });
  assert.deepEqual(alexandriaOptions({ next: { options: { slug: "orca" } }, options: [{ name: "slug", required: true }] }, "jito"), { slug: "orca" });
  assert.equal(alexandriaOptions({ options: [{ name: "chain", required: true }] }, "jito"), undefined);
});

test("defillamaSlug reads /protocol/<slug>", () => {
  assert.equal(defillamaSlug("https://defillama.com/protocol/jito"), "jito");
  assert.equal(defillamaSlug("https://defillama.com/chain/solana"), undefined);
});

test("tvlFromData reads the Alexandria defillama-com/crypto/protocol shape (tvl_usd, newest first)", () => {
  const day = 86_400;
  const now = 1_764_201_600;
  const tvl_history = Array.from({ length: 14 }, (_, i) => ({ date: now - i * day, tvl_usd: i === 0 ? 95 : 100 }));
  const r = tvlFromData({ slug: "jito", tvl_usd: 95, tvl_history });
  assert.equal(r?.change7dPct, -5);
  assert.equal(r?.tvlUsd, 95);
  assert.match(r?.method ?? "", /computed from TVL series/);
});

test("alexandriaOptions drops suggested options the tool does not declare", () => {
  const tool = { options: [{ name: "slug", required: true }, { name: "history_limit" }], next: { options: { providers: ["x"], level: "tools", history_limit: 5 } } };
  assert.deepEqual(alexandriaOptions(tool, "jito"), { history_limit: 5, slug: "jito" });
});
