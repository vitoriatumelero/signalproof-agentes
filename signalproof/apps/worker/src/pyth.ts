import { env } from "./config.js";
import type { PythHermesResponse } from "./types.js";

function hermesEndpoint(path: string, ids: string[]): string {
  const url = new URL(`${env.hermesUrl().replace(/\/$/, "")}/${path.replace(/^\//, "")}`);
  for (const id of ids) url.searchParams.append("ids[]", id.replace(/^0x/i, ""));
  url.searchParams.set("encoding", "base64");
  url.searchParams.set("parsed", "true");
  return url.toString();
}

async function fetchUpdates(url: string): Promise<PythHermesResponse> {
  // Since the Pyth Core upgrade (Aug 26, 2026) Hermes requires PYTH_API_KEY for
  // signed updates; without it every request returns 401.
  const headers: Record<string, string> = env.pythApiKey() ? { Authorization: `Bearer ${env.pythApiKey()}` } : {};
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Hermes ${response.status}: ${body.slice(0, 500)}`);
  }
  return await response.json() as PythHermesResponse;
}

export async function latestSignedUpdates(feedIds: string[]): Promise<PythHermesResponse> {
  const url = hermesEndpoint("v2/updates/price/latest", feedIds);
  console.log(`[pyth] GET latest signed updates (${feedIds.length} feeds)`);
  return fetchUpdates(url);
}

/** Hermes returns the first signed update at or after the requested Unix time. */
export async function signedUpdatesAtOrAfter(targetUnixSeconds: number, feedIds: string[]): Promise<PythHermesResponse> {
  const url = hermesEndpoint(`v2/updates/price/${Math.floor(targetUnixSeconds)}`, feedIds);
  console.log(`[pyth] GET historical signed updates at/after ${targetUnixSeconds}`);
  return fetchUpdates(url);
}

export function binaryData(response: PythHermesResponse): string[] {
  const data = response.binary?.data;
  if (!data?.length) throw new Error("Hermes returned no binary signed update payloads");
  return data;
}

export function parsedPublishTime(response: PythHermesResponse, feedId: string): number | undefined {
  const normalized = feedId.replace(/^0x/i, "").toLowerCase();
  return response.parsed?.find((item) => item.id.replace(/^0x/i, "").toLowerCase() === normalized)?.price.publish_time;
}
