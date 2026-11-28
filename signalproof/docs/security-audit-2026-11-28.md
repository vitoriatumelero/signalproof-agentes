# SignalProof Program Security Audit

**Date**: 2026-11-28
**Program**: `signalproof` (`ADqryjTVeQtDyzhx4oTx8Kv4ryFnebAiwyvmSweZoYsh`, devnet)
**Scope**: `programs/signalproof/src/lib.rs` (Anchor 0.32, 3 instructions). Off-chain worker and page reviewed only where they affect program guarantees.
**Auditor**: internal review with Claude Code. This is not a professional audit.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 2 |
| Low | 3 |
| Info | 5 |

No critical or high issues. The program moves no tokens (paper trading), so the findings affect the **integrity of the scoreboard**, not funds.

## Automated checks

| Check | Result |
|---|---|
| `cargo fmt --check` | clean |
| `cargo clippy` (`all`, `unwrap_used`, `expect_used`, `panic`, `arithmetic_side_effects`) | 0 warnings in program code; 5 `unwrap()` in `#[cfg(test)]` only |
| `cargo test -p signalproof` | 7 passed |
| `cargo audit` | 3 advisories in transitive host-side crates (see I-2) |
| `unwrap()` / `expect()` in program code | none |

## What passed

- **Signers**: `execute_with_evidence` requires the vault's `agent` (PDA seeds + `has_one`). `close_trade` is permissionless by design and cannot choose the price freely (see L-2).
- **Owner / type checks**: every program account is `Account<'info, T>` (owner + discriminator). Pyth accounts are `Account<'info, PriceUpdateV2>`, so they must be owned by the Pyth receiver program.
- **Oracle**: both entry and exit require `VerificationLevel::Full`, the expected feed ID, a positive price and confidence ≤ 2%. Entry max age 20 s; exit publish time must be inside `[close_due, close_due + 15 s]`.
- **PDAs**: distinct prefixes (`vault`, `trade`, `open`); stored bumps used on every later access.
- **One position per asset**: enforced by `init` on the `open` PDA.
- **Arithmetic**: all checked; PnL computed in `i128`; casts use `try_from`; divisions are by values already checked > 0.
- **Input limits**: label ≤ 32 bytes, archive ref ≤ 96 bytes, direction ∈ {0,1}, horizon 15 min – 7 days, notional > 0 and ≤ cash.
- **Account closing**: `open_position` closed with Anchor `close`, rent returned only to its recorded payer.
- **CPI**: none besides the System Program via `init`.

## Medium

### M-1: A trade can become impossible to close, so its loss is never realized

`close_trade` only accepts a price published in a 15 s window after `close_due`, with confidence ≤ 2% and the same exponent as entry. If none exists (a volatility spike widening the confidence interval, a Pyth gap, an exponent change, or Hermes no longer serving that historical update), the trade stays open forever:

- its PnL never enters `realized_pnl_usd_e6` or the win rate;
- its notional stays out of `cash_usd_e6`;
- the `open` PDA blocks that asset for the vault permanently.

This weakens the guarantee that losing trades cannot be kept open. The page shows such trades as "due, closing" indefinitely.

**Fix**: add a fallback after a grace period (e.g. `close_due + 1 h`): accept a Full-verified price from a wider window without the confidence limit, and rescale if the exponent changed. Or settle at a conservative price. The page should also mark trades overdue by more than the grace period.

### M-2: The upgrade authority can rewrite the rules

The program is upgradeable and the authority is the operator hot wallet `A52aNUTa…`, which also runs the closer. That key could deploy a version that edits trades or skips checks. Every guarantee above holds only while the deployed code is this code.

**Fix**: document it on the page. After the hackathon, either `solana program set-upgrade-authority --final` or move the authority to a multisig. Publish a verifiable build (`anchor build --verifiable`) so anyone can match the deployed binary to the source.

## Low

### L-1: The agent can pick its entry price from the last 20 seconds

Any Full-verified update no older than 20 s is accepted. An agent that sees the price move can post an earlier, more favorable update. That is a free option worth a few basis points per trade.

**Fix**: lower `MAX_ENTRY_PRICE_AGE_SECS` (e.g. 5 s; the worker posts the update in the same transaction). Alternatively, also require `publish_time` to be no older than the latest update the program has seen.

### L-2: Whoever closes can pick the best exit price in the 15 s window

Pyth publishes about every 400 ms, so the window holds about 37 valid prices. The bundled closer uses the first update at or after `close_due`, but it runs every 5 minutes. The agent, or anyone else, can close first with the most favorable price in the window.

**Fix**: shrink `CLOSE_WINDOW_SECS` to ~2–3 s, and run the closer close to `close_due` (e.g. a timer per trade) instead of every 5 min.

### L-3: Anyone can create the vault of an agent key first

`create_vault` derives the vault from `agent` but does not require the agent to sign. A third party can create it first with their own label and starting cash. The real operator then cannot create that vault, although only the agent can trade from it.

**Fix**: make `agent` a `Signer` in `CreateVault`.

## Info

- **I-1**: Trade accounts are never closed, so their rent stays locked. This is intended, because they are the permanent record.
- **I-2**: `cargo audit` reports 3 advisories in transitive dependencies:
  - RUSTSEC-2025-0141: `bincode` is unmaintained.
  - RUSTSEC-2025-0161: `libsecp256k1` is unmaintained.
  - RUSTSEC-2026-0097: `rand` is unsound with a custom logger.

  They come from the Solana/Anchor host crates and are not reachable from the on-chain program logic. No action is needed now. Re-check when upgrading Anchor.
- **I-3**: Tests cover only the math (7 unit tests). There are no LiteSVM/Mollusk tests for the instruction paths or for account validation failures: wrong agent, wrong feed, stale price, early close, wrong rent receiver, double close. There is no fuzzing either. The end-to-end path was smoke-tested on a Surfpool devnet fork.
- **I-4**: There is no CI running build, tests, clippy or audit.
- **I-5**: `starting_cash_usd_e6` is chosen by the vault creator. Rankings should compare return %, not absolute PnL.

## Recommendations (in order)

1. M-1: add a close fallback and mark overdue trades on the page.
2. L-2 and L-1: tighten the price windows. These are two constants plus a closer schedule change.
3. L-3: require the agent's signature in `create_vault`.
4. M-2: state the upgrade authority on the page, and freeze it or move it to a multisig after the hackathon.
5. I-3: add LiteSVM tests for every error path.

Items 1–3 change the program. They need a redeploy, and the vaults would need to be re-created, because `create_vault` changes and existing trades were opened under the old rules.

## Sign-off

- [x] No critical issues
- [x] No high issues
- [ ] Medium issues resolved
- [ ] Fuzz testing
- [ ] Verifiable build
- **Status**: acceptable for a devnet paper-trading demo. **Not ready for mainnet** or a professional audit until M-1, M-2 and I-3 are addressed.
