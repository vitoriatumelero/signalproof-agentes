import { Firecrawl } from "firecrawl";
import crypto from "node:crypto";
import { env } from "./config.js";
import type { EvidenceSource } from "./types.js";

let client: any;
function rawApp(): any {
  client ??= new Firecrawl({ apiKey: env.firecrawlApiKey() });
  return client;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let nextSlot = 0;

/**
 * Runs one Firecrawl request, spaced by FIRECRAWL_MIN_INTERVAL_MS (default 6.5 s,
 * under ~10 requests/min) and retried once after the wait a rate-limit error asks for.
 */
async function throttled<T>(run: (fc: any) => Promise<T>): Promise<T> {
  const interval = Number(process.env.FIRECRAWL_MIN_INTERVAL_MS ?? 6500);
  for (let attempt = 0; ; attempt += 1) {
    const wait = nextSlot - Date.now();
    if (wait > 0) await sleep(wait);
    nextSlot = Date.now() + interval;
    try {
      return await run(rawApp());
    } catch (error) {
      const message = (error as Error).message ?? "";
      if (attempt > 0 || !/rate limit/i.test(message)) throw error;
      const seconds = Number(/retry after (\d+)s/i.exec(message)?.[1] ?? 15);
      console.warn(`[firecrawl] rate limited, retrying in ${seconds + 1}s`);
      nextSlot = Date.now() + (seconds + 1) * 1000;
    }
  }
}

/**
 * Older SDK responses wrap results in `.data`. Firecrawl 4.x search results are
 * grouped by source (.web, .tools, ...) and reading `.data` on them throws, so
 * the access is guarded.
 */
function unwrap(response: any): any {
  if (!response || typeof response !== "object") return response;
  let data: unknown;
  try {
    data = response.data;
  } catch {
    return response;
  }
  return data && typeof data === "object" ? data : response;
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

/**
 * Firecrawl Search over recent news (last week) plus Alexandria in one call.
 * The news source returns dated articles; plain web results are mostly
 * undated price and guide pages that the freshness rule would exclude.
 */
export async function searchNewsAndAlexandria(query: string, limit = 8): Promise<SearchResult> {
  console.log(`[firecrawl] SEARCH sources=news,alexandria tbs=qdr:w q=${JSON.stringify(query)}`);
  const raw = unwrap(await throttled((fc) => fc.search(query, { limit, sources: ["news", "alexandria"], tbs: "qdr:w", domainTools: true } as any)));
  const web = ((raw.news ?? raw.web ?? []) as any[])
    .map((item) => ({ url: String(item.url ?? ""), title: String(item.title ?? ""), description: item.description }))
    .filter((item) => item.url.startsWith("http"));
  const tools = ((raw.tools ?? []) as any[]).slice(0, 5).map((item) => ({
    provider: item.provider, capability: item.capability, description: item.description
  }));
  return { web, tools };
}

/** A tool from the Alexandria catalogue, as returned by Firecrawl Search. */
export interface AlexandriaTool {
  provider: string;
  capability: string;
  description?: string;
  options?: Array<{ name: string; type?: string; required?: boolean }>;
  next?: { provider: string; capability: string; options?: Record<string, unknown> };
}

/** Semantic search over the Alexandria catalogue only (discovery, no execution). */
export async function findAlexandriaTools(query: string, limit = 5): Promise<AlexandriaTool[]> {
  console.log(`[firecrawl] SEARCH sources=alexandria q=${JSON.stringify(query)}`);
  const raw = unwrap(await throttled((fc) => fc.search(query, { limit, sources: ["alexandria"] } as any)));
  return ((raw.tools ?? []) as any[]).map((t) => ({
    provider: String(t.provider ?? ""),
    capability: String(t.capability ?? ""),
    description: t.description,
    options: Array.isArray(t.options) ? t.options : undefined,
    next: t.next
  }));
}

/** Full contract of one Alexandria capability (options with names and types). */
export async function alexandriaToolContract(provider: string, capability: string): Promise<AlexandriaTool | undefined> {
  const raw: any = await throttled((fc) => fc.findTools({ providers: [provider], capabilities: [capability], expand: ["options"], level: "tools" }));
  const item = (raw?.items ?? [])[0];
  if (!item) return undefined;
  // Not `item.next`: in find-tools results that is the next catalogue page, not a ready call.
  return {
    provider,
    capability,
    description: item.description,
    options: Array.isArray(item.options) ? item.options : undefined
  };
}

export interface AlexandriaResult {
  provider: string;
  capability: string;
  options: Record<string, unknown>;
  data: unknown;
  recordedAt?: string;
  creditsCost?: number;
}

/** Executes one Alexandria capability through Firecrawl Scrape. */
export async function runAlexandria(call: { provider: string; capability: string; options: Record<string, unknown> }): Promise<AlexandriaResult> {
  console.log(`[firecrawl] ALEXANDRIA ${call.provider}/${call.capability} ${JSON.stringify(call.options)}`);
  const raw = unwrap(await throttled((fc) => fc.scrape({ alexandria: call } as any)));
  const result = (raw.alexandria ?? [])[0];
  if (!result) throw new Error("Alexandria returned no result");
  if (result.error) throw new Error(`Alexandria ${result.error.code}: ${result.error.message}`);
  return { ...call, data: result.data, recordedAt: result.recordedAt, creditsCost: result.creditsCost };
}

/**
 * Scrapes a page as Markdown and runs Firecrawl JSON extraction in the same
 * call. Returns an evidence record with the full Markdown and its SHA-256.
 */
export async function scrapeAsEvidence(url: string, schema: object, prompt: string, titleHint = ""): Promise<EvidenceSource> {
  console.log(`[firecrawl] SCRAPE ${url} [markdown + json]`);
  const raw = unwrap(await throttled((fc) => fc.scrape(url, {
    onlyMainContent: true,
    formats: ["markdown", { type: "json", schema, prompt }]
  } as any)));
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
