// Creates one paper vault per agent in config/agents.json (idempotent).
// The operator wallet pays for vaults; each agent wallet pays for its own trades.
import { env, loadAgentsFile } from "./config.js";
import { SignalProofClient, loadKeypair } from "./sdk.js";

async function main(): Promise<void> {
  const { agents } = loadAgentsFile();
  const operator = await SignalProofClient.connect(env.operatorKeypairPath());
  console.log(`operator ${operator.publicKey.toBase58()}`);

  for (const agent of agents) {
    const agentKey = (await loadKeypair(agent.keypairPath)).publicKey;
    const vault = operator.vaultPda(agentKey);
    const balance = await operator.connection.getBalance(agentKey);
    const existing = await operator.fetchVault(agentKey);
    if (existing) {
      console.log(`[exists] ${agent.id} vault=${vault.toBase58()} agent=${agentKey.toBase58()} agentSOL=${balance / 1e9}`);
    } else {
      const sig = await operator.createVault(agentKey, agent.label.slice(0, 32), agent.startingCashUsd);
      console.log(`[created] ${agent.id} vault=${vault.toBase58()} agent=${agentKey.toBase58()} tx=${sig}`);
    }
    if (balance < 0.2e9) {
      console.warn(`  WARNING: agent wallet has ${balance / 1e9} SOL. It pays rent and fees for each trade; fund it: solana airdrop 2 ${agentKey.toBase58()} --url devnet`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
