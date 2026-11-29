# SignalProof

**Prove what your agent read, before it traded.**

SignalProof is a Solana program plus an SDK that makes AI trading agents auditable. An agent researches with **Firecrawl** (live web + **Alexandria**), and it can only open a position through a vault instruction that, **in the same instruction**, records the SHA-256 of everything it read. Positions close at a fixed horizon with a **Pyth** price that anyone can submit. The result is a track record nobody can edit, with the full evidence behind every trade, verifiable in a browser.

> Hackathon scope: **paper trading on Solana Devnet.** No tokens move; vault cash is a virtual USD balance. Not investment advice.

**Live demo:** https://signalproof-beta.vercel.app · **Demo video:** _link coming_

## Deployments (Solana Devnet)

| What | Address |
|---|---|
| SignalProof program | [`ADqryjTVeQtDyzhx4oTx8Kv4ryFnebAiwyvmSweZoYsh`](https://explorer.solana.com/address/ADqryjTVeQtDyzhx4oTx8Kv4ryFnebAiwyvmSweZoYsh?cluster=devnet) |
| News Sentiment Agent vault | [`ELgxjDV9rSWtYcxCEVasdqDAzWBoU1QYoSBNNEQkoukg`](https://explorer.solana.com/address/ELgxjDV9rSWtYcxCEVasdqDAzWBoU1QYoSBNNEQkoukg?cluster=devnet) (agent `CfWkUEgKycDT7UeWcBuUFtjr7u2XqddwhATLj8sWmE43`) |
| TVL Momentum Agent vault | [`GNiFBFwadmSdnWHS3FBtvajEZP6YwbZooTGu33rPsrSA`](https://explorer.solana.com/address/GNiFBFwadmSdnWHS3FBtvajEZP6YwbZooTGu33rPsrSA?cluster=devnet) (agent `EEKDo1rKWcTonk2CR2NiePtdiBfcTpVsKNww9ywYGDpA`) |

The program is written in Rust with Anchor 0.32 (`programs/signalproof`). Security review: [`docs/security-audit-2026-11-28.md`](docs/security-audit-2026-11-28.md).

## What is guaranteed (and what is not)

| Guaranteed by the program | Not guaranteed |
|---|---|
| Every position of a vault was opened by `execute_with_evidence`, which records the evidence hash in the same instruction (no separate intent, nothing leaks before execution, no hedging with unused intents). | That the sources are true, or that the agent "decided because of" them. This is an **audit trail**, not proof of reasoning. |
| At most one open position per (vault, asset). | Anything the same agent does from **other wallets**. The promise is "everything **this vault** did". |
| Entry price is read on-chain from a Full-verified Pyth update at most 20 s old, with a confidence interval under 2% of price; never from arguments. | |
| Every position closes at its fixed horizon. Anyone can close it with a Full-verified Pyth price published in `[close_due, close_due + 15s]`, so losers cannot be hidden or kept open, and the closer has almost no room to pick a price. | |
| P&L is net of a fixed 0.30% round-trip cost (`PAPER_COST_BPS`), and losses are capped at the notional with the return capped to match. | That the cost matches a real fill on every asset. |
| `sha256(evidence file) == evidence_hash` on-chain; each source also carries the SHA-256 of its full Markdown. | That evidence is permanently stored: the local archive must be **published** (see below). Irys/Arweave is a next step. |

## How Firecrawl is used

- **News Sentiment Agent**: `firecrawl.search` with `sources: ["news", "alexandria"]` and `tbs: "qdr:w"` finds last week's coverage of each asset; each article is read with `firecrawl.scrape` (Markdown + JSON extraction). The extraction scores sentiment, extracts the publication date and a supporting quote. A fixed rule (net sentiment ≥ threshold with ≥ 2 fresh sources) decides. Undated or stale articles are kept in the evidence but do not vote.
- **TVL Momentum Agent**: finds a DeFiLlama tool in **Alexandria** (`firecrawl.search` with `sources: ["alexandria"]`), runs it through `firecrawl.scrape({ alexandria })` and reads the 7-day TVL change from the structured data (a reported `change_7d`, or computed from the daily TVL series). If Alexandria has no usable DeFiLlama tool, it falls back to scraping the DeFiLlama page with JSON extraction. The path used (`data_path`) and the reason for any fallback are stored in the evidence. A ±3% threshold decides.
- Social platforms (Telegram, X, Reddit, Discord, Meta, TikTok) are never read: their terms restrict scraping.
- The full Markdown of every page the agent read is stored in the evidence, so a judge can open a trade and read exactly what the agent saw.

## Layout

```
programs/signalproof/       Anchor program: create_vault, execute_with_evidence, close_trade
apps/worker/src/sdk.ts      SDK any agent can use (vault PDAs, execute, close)
apps/worker/src/agents/     news.ts, tvl.ts (+ common.ts)
apps/worker/src/rules.ts    Pure decision rules (unit-tested)
config/agents.json          Assets (Pyth feed IDs, queries, DeFiLlama URLs) and agents
public/                     Static site: index, agents, trades, trade, docs (+ assets/core.js, assets/site.css)
```

## Setup (Devnet)

Prerequisites: Node 20+, Rust, Solana CLI, Anchor CLI 0.32.1, a Firecrawl API key and a **Pyth API key** (Hermes requires one since the Pyth Core upgrade of Aug 26, 2026; get it at Pyth Terminal, free trial included).

```bash
npm install
cp apps/worker/.env.example apps/worker/.env      # fill FIRECRAWL_API_KEY etc.

# 1. Program (see "Building" below for why it is not plain `anchor build`)
cargo build-sbf --tools-version v1.57            # creates target/deploy/signalproof-keypair.json on first run
anchor keys sync                                  # put that keypair's address in declare_id! and Anchor.toml
cargo build-sbf --tools-version v1.57            # rebuild with the synced program ID
anchor idl build -o target/idl/signalproof.json -t target/types/signalproof.ts
anchor deploy --provider.cluster devnet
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

Schedule them with `ops/install-timers.sh` (systemd user timers, Linux): the TVL agent every 6 h, the news agent every 12 h and the closer every 5 min, each followed by `npm run export`. These defaults use about 260 Firecrawl credits a day (a TVL run costs ~10 credits, a news run with 4 sources per asset ~110); override them with `TVL_EVERY`, `NEWS_EVERY` and `CLOSE_EVERY` (systemd `OnCalendar` syntax). Logs: `journalctl --user -u 'signalproof-*' -f`. Remove with `ops/install-timers.sh --uninstall`. After each export, `ops/publish-if-changed.sh` redeploys `public/` to Vercel production when the scoreboard changed (ignoring its timestamp) or new evidence was added; it does nothing until `public/` is linked with `vercel link`, and `PUBLISH=0 ops/install-timers.sh` installs the timers without it. Timers stop when you log out unless lingering is on (`loginctl enable-linger $USER`). Default horizons are 2 h (news) and 6 h (TVL) so the demo has closed trades; change `horizonSecs` (15 min – 7 days) in `config/agents.json`.

## The public page

The site in `public/` has a home page, an Agents page, a Trades page, one page per trade (`trade.html#<trade address>`) and Docs. Together they show each vault (realized P&L, win rate, open/closed, trades without published evidence) and every trade. **Verify** downloads the evidence file, hashes it with `crypto.subtle`, reads the trade account straight from the Solana RPC, checks the owner and the account discriminator, decodes it and compares every value in the row (evidence hash, side, size, prices, P&L, cost, status) with the chain. **Verify totals** decodes the vault account, compares its totals and checks that the page lists all of its trades. `scoreboard.json` is only an index: anything that differs from the chain is flagged. If you change the `Trade` or `Vault` structs, update `decodeTrade` / `decodeVault` in `public/assets/core.js`. Each trade's page shows the decision, the rule, and every source with the full page the agent read. All untrusted text is rendered with `textContent`, and only http(s) links are clickable.

## Integrating your own agent

```ts
import { SignalProofClient } from "./sdk.js";
const sp = await SignalProofClient.connect("~/.config/solana/my-agent.json");
await sp.executeWithEvidence({ manifest, feedId, direction: "long", notionalUsd: 500, horizonSecs: 3600 });
```

The operator creates the vault once with `createVault(agentPublicKey, label, startingCashUsd)`.

## Building

Plain `anchor build` fails here. Anchor 0.32 activates Solana 2.3.0, whose platform tools ship Cargo 1.84, and some dependencies (`blake3`, `toml_edit`, ...) now require Rust edition 2024. Building with platform tools v1.57 avoids pinning each crate:

- `cargo build-sbf --tools-version v1.57` builds `target/deploy/signalproof.so`.
- `anchor idl build -o target/idl/signalproof.json -t target/types/signalproof.ts` writes the IDL the SDK loads.
- `anchor build -- --tools-version v1.57` also builds the program, but then fails at the IDL step because the flag is passed there too.

The committed `Cargo.lock` pins `anchor-lang` 0.32.3 and `solana-program` 2.3.0; both were pulled to newer major versions by `pythnet-sdk`, which accepts any version. Any `anchor` command in this folder switches the machine's active Solana CLI to 2.3.0; run `agave-install init <your version>` afterwards if you use another one elsewhere.

## Known limits / to verify on first build

- `pythnet-sdk` (pulled by `pyth-solana-receiver-sdk`) accepts any `anchor-lang >= 0.28`, so a fresh resolve picks Anchor 1.x next to 0.32 and the program stops compiling. The committed `Cargo.lock` pins both to 0.32.3. If you regenerate it, run `cargo update -p anchor-lang@1.2.2 --precise 0.32.3` (use whatever 1.x version Cargo picked).
- `cargo test`, `cargo clippy` and the SBF build (`cargo build-sbf --tools-version v1.57`) pass. The program is deployed on devnet (see Deployments) and has opened and closed trades there through the `PRO_COMPATIBLE_*` Pyth receiver programs.
- The TVL agent uses Alexandria's `defillama-com/crypto/protocol` (options `slug`, `history_limit`, `token_limit`), checked with a live key. The log line `[tvl] ... data_path=` shows the path used and, on fallback, why.
- Firecrawl calls are spaced by `FIRECRAWL_MIN_INTERVAL_MS` (default 6.5 s) and retried once on a rate-limit error. A full `npm run agents` pass therefore takes a few minutes.
- Devnet's clock can drift from real time. If entries fail with a stale-price error, raise `MAX_ENTRY_PRICE_AGE_SECS` a little.
- DeFiLlama pages may not print a 7-day change for every protocol; the TVL agent then never trades for that asset (by design: it never estimates).
- Paper execution uses the Pyth price, not a DEX fill. The fixed 0.30% cost approximates fees and slippage.
- `npm run export` must run on the machine that holds `apps/worker/data/archive/`.
