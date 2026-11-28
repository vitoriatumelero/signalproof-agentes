// Runs one pass of each agent over every asset. Schedule it (e.g. every 30 min).
//
//   npm run agents               -> all agents
//   AGENT=news npm run agents    -> one agent
import { assertFeedId, loadAgentsFile } from "./config.js";
import { SignalProofClient } from "./sdk.js";
import { runNewsAgent } from "./agents/news.js";
import { runTvlAgent } from "./agents/tvl.js";
import type { AgentRunResult } from "./agents/common.js";

async function main(): Promise<void> {
  const { assets, agents } = loadAgentsFile();
  const only = process.env.AGENT || undefined;
  const selected = agents.filter((agent) => !only || agent.id === only);
  if (selected.length === 0) throw new Error(`No agent matches AGENT=${only}`);

  for (const agent of selected) {
    const client = await SignalProofClient.connect(agent.keypairPath);
    const vault = await client.fetchVault();
    if (!vault) {
      console.error(`[${agent.id}] no vault for ${client.publicKey.toBase58()}. Run: npm run create-vaults`);
      continue;
    }
    console.log(`\n=== ${agent.label} (${agent.id}) | vault ${client.vaultPda().toBase58()} | cash $${(Number(vault.cashUsdE6.toString()) / 1e6).toFixed(2)}`);
    const results: AgentRunResult[] = [];

    for (const asset of assets.filter((a) => !a.agents || a.agents.includes(agent.id))) {
      let feedId: string;
      try {
        feedId = assertFeedId(asset.feedId, asset.symbol);
      } catch (error) {
        results.push({ asset: asset.symbol, outcome: "skipped", detail: (error as Error).message });
        continue;
      }
      try {
        if (await client.hasOpenPosition(feedId)) {
          results.push({ asset: asset.symbol, outcome: "skipped", detail: "position already open" });
          continue;
        }
        const current = await client.fetchVault();
        if (Number(current.cashUsdE6.toString()) < agent.notionalUsd * 1e6) {
          results.push({ asset: asset.symbol, outcome: "skipped", detail: "not enough paper cash" });
          continue;
        }
        const result = agent.strategy === "news-sentiment"
          ? await runNewsAgent(agent, asset, feedId, client)
          : await runTvlAgent(agent, asset, feedId, client);
        results.push(result);
      } catch (error) {
        results.push({ asset: asset.symbol, outcome: "error", detail: (error as Error).message });
      }
    }

    for (const r of results) console.log(`  ${r.asset.padEnd(6)} ${r.outcome.padEnd(9)} ${r.detail}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
