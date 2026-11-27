import { Firecrawl } from "firecrawl";
import crypto from "node:crypto";
import { env } from "./config.js";
import type { EvidenceSource } from "./types.js";

let client: any;
function app(): any {
  client ??= new Firecrawl({ apiKey: env.firecrawlApiKey() });
  return client;
}

function unwrap(response: any): any {
  return response && typeof response.data === "object" && response.data !== null ? response.data : response;
}

export interface SearchHit {
  url: string;
  title: string;
  description?: string;
}

export interface SearchResult {
  web: SearchHit[];
  /** Alexandria tool/provider matches returned alongside web results. */
  tools: unknown[];
}

/** Firecrawl Search over the live web plus Alexandria in one call. */
export async function searchWebAndAlexandria(query: string, limit = 8): Promise<SearchResult> {
  console.log(`[firecrawl] SEARCH sources=web,alexandria q=${JSON.stringify(query)}`);
  const raw = unwrap(await app().search(query, { limit, sources: ["web", "alexandria"], domainTools: true } as any));
  const web = ((raw.web ?? []) as any[])
    .map((item) => ({ url: String(item.url ?? ""), title: String(item.title ?? ""), description: item.description }))
    .filter((item) => item.url.startsWith("http"));
  const tools = ((raw.tools ?? []) as any[]).slice(0, 5).map((item) => ({
    provider: item.provider, capability: item.capability, description: item.description
  }));
  return { web, tools };
}

/**
 * Scrapes a page as Markdown and runs Firecrawl JSON extraction in the same
 * call. Returns an evidence record with the full Markdown and its SHA-256.
 */
export async function scrapeAsEvidence(url: string, schema: object, prompt: string, titleHint = ""): Promise<EvidenceSource> {
  console.log(`[firecrawl] SCRAPE ${url} [markdown + json]`);
  const raw = unwrap(await app().scrape(url, {
    onlyMainContent: true,
    formats: ["markdown", { type: "json", schema, prompt }]
  } as any));
  const markdown = String(raw.markdown ?? "");
  let extracted = raw.json;
  if (typeof extracted === "string") extracted = JSON.parse(extracted);
  if (!extracted || typeof extracted !== "object") throw new Error(`Firecrawl JSON extraction missing for ${url}`);
  return {
    url,
    title: String(raw.metadata?.title ?? titleHint ?? ""),
    fetchedAt: new Date().toISOString(),
    contentSha256: crypto.createHash("sha256").update(markdown, "utf8").digest("hex"),
    markdown,
    extracted: extracted as Record<string, unknown>
  };
}
