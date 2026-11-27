import { env, loadAgentsFile, normalizeFeedId } from "./config.js";

interface HermesFeed {
  id: string;
  attributes?: { symbol?: string; display_symbol?: string; description?: string; asset_type?: string };
}

async function main(): Promise<void> {
  const { assets } = loadAgentsFile();
  const headers: Record<string, string> = env.pythApiKey() ? { Authorization: `Bearer ${env.pythApiKey()}` } : {};
  for (const asset of assets) {
    const url = new URL(`${env.hermesUrl().replace(/\/$/, "")}/v2/price_feeds`);
    url.searchParams.set("query", asset.symbol);
    url.searchParams.set("asset_type", "crypto");
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Hermes feed-list request failed: ${response.status}`);
    const feeds = await response.json() as HermesFeed[];
    const matches = feeds.filter((feed) => {
      const base = (feed.attributes?.display_symbol ?? feed.attributes?.symbol ?? "").toUpperCase();
      return base.includes(`${asset.symbol.toUpperCase()}/USD`) || base.includes(`${asset.symbol.toUpperCase()}USD`);
    });
    console.log(`\n${asset.name} (${asset.symbol}) — ${matches.length} candidate USD feed(s)`);
    for (const feed of matches.slice(0, 12)) {
      console.log(`  ${feed.id} | ${feed.attributes?.display_symbol ?? feed.attributes?.symbol ?? ""} | ${feed.attributes?.description ?? ""}`);
    }
    if (asset.feedId && !matches.some((feed) => normalizeFeedId(feed.id) === normalizeFeedId(asset.feedId))) {
      console.warn("  WARNING: configured feedId is not among current matches");
    }
    console.log(matches.length === 1
      ? "  ACTION: check the description, then copy this ID into config/agents.json."
      : "  ACTION: choose the correct <SYMBOL>/USD feed manually; if none exists, replace this asset.");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
