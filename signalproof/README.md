# SignalProof

**Prove what your agent read, before it traded.**

SignalProof is a Solana program plus an SDK that makes AI trading agents auditable. An agent researches with **Firecrawl** (live web + **Alexandria**), and it can only open a position through a vault instruction that, **in the same instruction**, records the SHA-256 of everything it read. Positions close at a fixed horizon with a **Pyth** price that anyone can submit. The result is a track record nobody can edit, with the full evidence behind every trade, verifiable in a browser.

> Hackathon scope: **paper trading on Solana Devnet.** No tokens move; vault cash is a virtual USD balance. Not investment advice.

## What is guaranteed (and what is not)

| Guaranteed by the program | Not guaranteed |
|---|---|
| Every position of a vault was opened by `execute_with_evidence`, which records the evidence hash in the same instruction (no separate intent, nothing leaks before execution, no hedging with unused intents). | That the sources are true, or that the agent "decided because of" them. This is an **audit trail**, not proof of reasoning. |
| At most one open position per (vault, asset). | Anything the same agent does from **other wallets**. The promise is "everything **this vault** did". |
| Entry price is read on-chain from a fresh, Full-verified Pyth update; never from arguments. | |
| Every position closes at its fixed horizon. Anyone can close it with a Full-verified Pyth price published in `[close_due, close_due + 120s]`, so losers cannot be hidden or kept open. | |
| `sha256(evidence file) == evidence_hash` on-chain; each source also carries the SHA-256 of its full Markdown. | That evidence is permanently stored: the local archive must be **published** (see below). Irys/Arweave is a next step. |

## How Firecrawl is used

- **News Sentiment Agent**: `firecrawl.search` with `sources: ["web", "alexandria"]` finds recent coverage of each asset; each article is read with `firecrawl.scrape` (Markdown + JSON extraction). The extraction scores sentiment, extracts the publication date and a supporting quote. A fixed rule (net sentiment ≥ threshold with ≥ 2 fresh sources) decides. Undated or stale articles are kept in the evidence but do not vote.
- **TVL Momentum Agent**: `firecrawl.scrape` reads the protocol's DeFiLlama page and extracts the 7-day TVL change; a ±5% threshold decides.
- Social platforms (Telegram, X, Reddit, Discord, Meta, TikTok) are never read: their terms restrict scraping.
- The full Markdown of every page the agent read is stored in the evidence, so a judge can open a trade and read exactly what the agent saw.

## Layout

```
programs/signalproof/       Anchor program: create_vault, execute_with_evidence, close_trade
apps/worker/src/sdk.ts      SDK any agent can use (vault PDAs, execute, close)
apps/worker/src/agents/     news.ts, tvl.ts (+ common.ts)
apps/worker/src/rules.ts    Pure decision rules (unit-tested)
config/agents.json          Assets (Pyth feed IDs, queries, DeFiLlama URLs) and agents
public/index.html           Static scoreboard with in-browser verification
```

## Setup (Devnet)

Prerequisites: Node 20+, Rust, Solana CLI, Anchor CLI 0.32.1, a Firecrawl API key.

```bash
npm install
cp apps/worker/.env.example apps/worker/.env      # fill FIRECRAWL_API_KEY etc.

# 1. Program
mkdir -p target/deploy
solana-keygen new --no-bip39-passphrase -o target/deploy/signalproof-keypair.json
anchor keys sync && anchor build && anchor deploy --provider.cluster devnet
# put the program address in PROGRAM_ID in apps/worker/.env
cargo test -p signalproof                          # PnL math unit tests

# 2. Wallets (operator + one per agent), fund them on devnet
solana-keygen new --no-bip39-passphrase -o ~/.config/solana/signalproof-agent-news.json
solana-keygen new --no-bip39-passphrase -o ~/.config/solana/signalproof-agent-tvl.json
solana airdrop 2 <each pubkey> --url devnet

# 3. Pyth feeds: fill feedId for each asset in config/agents.json
npm run check-feeds

# 4. Vaults, agents, closer
npm run create-vaults
npm run agents                  # or: AGENT=news npm run agents
npm run close                   # closes due positions (permissionless)

# 5. Verify and publish
npm run verify                  # archive file == on-chain hash; source Markdown hashes
npm run export                  # writes public/data/scoreboard.json + public/evidence/*.json
npx serve public                # or deploy /public to Vercel/Netlify
npm test                        # decision-rule unit tests
```

Schedule `agents` every 30–60 min and `close` every 5 min (cron, or a loop in a terminal). Default horizons are 2 h (news) and 6 h (TVL) so the demo has closed trades; change `horizonSecs` (15 min – 7 days) in `config/agents.json`.

## The public page

`public/index.html` shows each vault (realized P&L, win rate, open/closed) and every trade. **Verify** downloads the evidence file, hashes it with `crypto.subtle`, reads the trade account straight from the Solana RPC, checks the owner is the SignalProof program, and compares bytes 48–80 (the `evidence_hash`). **Open** shows the decision, the rule, and every source with the full page the agent read. All untrusted text is rendered with `textContent`, and only http(s) links are clickable.

## Integrating your own agent

```ts
import { SignalProofClient } from "./sdk.js";
const sp = await SignalProofClient.connect("~/.config/solana/my-agent.json");
await sp.executeWithEvidence({ manifest, feedId, direction: "long", notionalUsd: 500, horizonSecs: 3600 });
```

The operator creates the vault once with `createVault(agentPublicKey, label, startingCashUsd)`.

## Known limits / to verify on first build

- Not compiled in the authoring environment. Run `anchor build` first and check that `anchor-lang 0.32.1` and `pyth-solana-receiver-sdk 1.2.0` (feature `pro-compatible`) resolve together; also confirm the `PRO_COMPATIBLE_*` constants exist in `@pythnetwork/pyth-solana-receiver`.
- Confirm the Hermes endpoint (`hermes.pyth.network`) and that the Firecrawl SDK accepts `sources: ["web", "alexandria"]` with `domainTools`.
- DeFiLlama pages may not print a 7-day change for every protocol; the TVL agent then never trades for that asset (by design: it never estimates).
- Paper execution uses the Pyth price, not a DEX fill: no slippage or fees.
- `npm run export` must run on the machine that holds `apps/worker/data/archive/`.
