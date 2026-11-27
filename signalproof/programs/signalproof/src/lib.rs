//! SignalProof: paper-trading vaults for AI agents where every trade carries
//! committed evidence.
//!
//! Guarantees (scope: "everything THIS vault did", not "everything the agent did"):
//! - The only way to change a vault's positions is `execute_with_evidence`, which
//!   records the evidence hash and opens the position in the same instruction.
//!   There is no separate "intent" step, so nothing leaks before execution and
//!   an agent cannot record both directions and keep only the winner.
//! - At most one open position per (vault, asset).
//! - Every position has a fixed horizon chosen at entry. After it, anyone can
//!   close it with a Full-verified Pyth price published inside a narrow window,
//!   so losing trades cannot be kept open or hidden.
//! - Entry and exit prices are read from Pyth `PriceUpdateV2` accounts by this
//!   program, never from instruction arguments. Both must be fresh (entry) or
//!   inside a short window (exit), with a confidence interval under 2% of price.
//! - A fixed round-trip cost (`PAPER_COST_BPS`) is charged on close, so paper
//!   results are not better than a real fill would be.
//!
//! This is PAPER trading: no tokens move. Cash is a virtual USD balance.

use anchor_lang::prelude::*;
use pyth_solana_receiver_sdk::price_update::{PriceUpdateV2, VerificationLevel};

declare_id!("GFjyE1Mz3oJE4cGg8nCPHR8PzkA4EaBAq9pRwkosHGXW");

/// Short so the agent cannot pick a stale price after the market has moved.
const MAX_ENTRY_PRICE_AGE_SECS: u64 = 20;
/// Short so whoever closes cannot pick the best price inside the window.
const CLOSE_WINDOW_SECS: i64 = 15;
/// Pyth confidence interval must be at most 2% of the price.
const MAX_CONF_BPS: u128 = 200;
/// Simulated round-trip fees + slippage, charged on close.
const PAPER_COST_BPS: i64 = 30;
const MIN_HORIZON_SECS: i64 = 15 * 60;
const MAX_HORIZON_SECS: i64 = 7 * 24 * 60 * 60;
const MAX_ARCHIVE_REF_LEN: usize = 96;
const MAX_LABEL_LEN: usize = 32;

pub const DIRECTION_LONG: u8 = 0;
pub const DIRECTION_SHORT: u8 = 1;
pub const STATUS_OPEN: u8 = 0;
pub const STATUS_CLOSED: u8 = 1;

#[program]
pub mod signalproof {
    use super::*;

    /// Creates one paper vault per agent key. `authority` pays and owns it;
    /// only `agent` can trade from it.
    pub fn create_vault(
        ctx: Context<CreateVault>,
        agent: Pubkey,
        label: String,
        starting_cash_usd_e6: u64,
    ) -> Result<()> {
        require!(label.len() <= MAX_LABEL_LEN, SignalProofError::LabelTooLong);
        let starting_cash = i64::try_from(starting_cash_usd_e6)
            .map_err(|_| error!(SignalProofError::InvalidAmount))?;
        require!(starting_cash > 0, SignalProofError::InvalidAmount);

        let vault = &mut ctx.accounts.vault;
        vault.authority = ctx.accounts.authority.key();
        vault.agent = agent;
        vault.label = label;
        vault.starting_cash_usd_e6 = starting_cash;
        vault.cash_usd_e6 = starting_cash;
        vault.trade_count = 0;
        vault.open_count = 0;
        vault.closed_count = 0;
        vault.win_count = 0;
        vault.realized_pnl_usd_e6 = 0;
        vault.created_at = Clock::get()?.unix_timestamp;
        vault.bump = ctx.bumps.vault;
        Ok(())
    }

    /// Records the evidence hash and opens the paper position atomically.
    pub fn execute_with_evidence(
        ctx: Context<ExecuteWithEvidence>,
        args: ExecuteArgs,
    ) -> Result<()> {
        require!(
            args.archive_ref.len() <= MAX_ARCHIVE_REF_LEN,
            SignalProofError::ArchiveRefTooLong
        );
        require!(
            args.direction == DIRECTION_LONG || args.direction == DIRECTION_SHORT,
            SignalProofError::InvalidDirection
        );
        require!(
            args.horizon_secs >= MIN_HORIZON_SECS && args.horizon_secs <= MAX_HORIZON_SECS,
            SignalProofError::InvalidHorizon
        );
        let notional = i64::try_from(args.notional_usd_e6)
            .map_err(|_| error!(SignalProofError::InvalidAmount))?;
        require!(notional > 0, SignalProofError::InvalidAmount);

        let clock = Clock::get()?;
        // Enforces VerificationLevel::Full, the feed ID and freshness.
        let price = ctx.accounts.price_update.get_price_no_older_than(
            &clock,
            MAX_ENTRY_PRICE_AGE_SECS,
            &args.feed_id,
        )?;
        require!(price.price > 0, SignalProofError::InvalidPrice);
        check_confidence(price.price, price.conf)?;

        let vault_key = ctx.accounts.vault.key();
        let agent_key = ctx.accounts.agent.key();

        let vault = &mut ctx.accounts.vault;
        require!(
            vault.cash_usd_e6 >= notional,
            SignalProofError::InsufficientCash
        );
        let index = vault.trade_count;
        vault.cash_usd_e6 = vault
            .cash_usd_e6
            .checked_sub(notional)
            .ok_or(error!(SignalProofError::MathOverflow))?;
        vault.trade_count = index
            .checked_add(1)
            .ok_or(error!(SignalProofError::MathOverflow))?;
        vault.open_count = vault
            .open_count
            .checked_add(1)
            .ok_or(error!(SignalProofError::MathOverflow))?;

        let close_due = clock
            .unix_timestamp
            .checked_add(args.horizon_secs)
            .ok_or(error!(SignalProofError::MathOverflow))?;

        let trade = &mut ctx.accounts.trade;
        trade.vault = vault_key;
        trade.index = index;
        trade.evidence_hash = args.evidence_hash;
        trade.archive_ref = args.archive_ref;
        trade.feed_id = args.feed_id;
        trade.direction = args.direction;
        trade.notional_usd_e6 = notional;
        trade.entry_price = price.price;
        trade.entry_exponent = price.exponent;
        trade.entry_publish_time = price.publish_time;
        trade.opened_at = clock.unix_timestamp;
        trade.opened_slot = clock.slot;
        trade.horizon_secs = args.horizon_secs;
        trade.close_due = close_due;
        trade.status = STATUS_OPEN;
        trade.exit_price = 0;
        trade.exit_publish_time = 0;
        trade.pnl_usd_e6 = 0;
        trade.return_bps = 0;
        trade.cost_usd_e6 = 0;
        trade.closed_by = Pubkey::default();
        trade.bump = ctx.bumps.trade;

        let open = &mut ctx.accounts.open_position;
        open.vault = vault_key;
        open.feed_id = args.feed_id;
        open.trade_index = index;
        open.rent_payer = agent_key;
        open.bump = ctx.bumps.open_position;

        emit!(TradeExecuted {
            vault: vault_key,
            index,
            evidence_hash: args.evidence_hash,
            feed_id: args.feed_id,
            direction: args.direction,
            notional_usd_e6: notional,
            entry_price: price.price,
            entry_exponent: price.exponent,
            opened_slot: clock.slot,
            close_due,
        });
        Ok(())
    }

    /// Permissionless: anyone can close a position once its horizon has passed,
    /// using a Full-verified Pyth update published in [close_due, close_due + window].
    pub fn close_trade(ctx: Context<CloseTrade>, trade_index: u64) -> Result<()> {
        let clock = Clock::get()?;
        let closer = ctx.accounts.closer.key();
        let trade = &mut ctx.accounts.trade;
        require!(
            trade.index == trade_index,
            SignalProofError::TradeIndexMismatch
        );
        require!(trade.status == STATUS_OPEN, SignalProofError::AlreadyClosed);
        require!(
            clock.unix_timestamp >= trade.close_due,
            SignalProofError::CloseTooEarly
        );

        let update = &ctx.accounts.price_update;
        // Historical update: it is older than `now` by design, so check Full
        // verification, feed ID and the publish-time window explicitly.
        require!(
            update.verification_level.gte(VerificationLevel::Full),
            SignalProofError::InsufficientPythVerification
        );
        let exit = update.get_price_unchecked(&trade.feed_id)?;
        require!(exit.price > 0, SignalProofError::InvalidPrice);
        check_confidence(exit.price, exit.conf)?;
        let window_end = trade
            .close_due
            .checked_add(CLOSE_WINDOW_SECS)
            .ok_or(error!(SignalProofError::MathOverflow))?;
        require!(
            exit.publish_time >= trade.close_due && exit.publish_time <= window_end,
            SignalProofError::PriceOutsideCloseWindow
        );
        require!(
            exit.exponent == trade.entry_exponent,
            SignalProofError::ExponentChanged
        );

        let settlement = settle(
            trade.direction,
            trade.notional_usd_e6,
            trade.entry_price,
            exit.price,
        )?;
        let pnl = settlement.pnl;
        let proceeds = trade
            .notional_usd_e6
            .checked_add(pnl)
            .ok_or(error!(SignalProofError::MathOverflow))?;

        trade.status = STATUS_CLOSED;
        trade.exit_price = exit.price;
        trade.exit_publish_time = exit.publish_time;
        trade.pnl_usd_e6 = pnl;
        trade.return_bps = settlement.return_bps;
        trade.cost_usd_e6 = settlement.cost;
        trade.closed_by = closer;

        let vault = &mut ctx.accounts.vault;
        vault.cash_usd_e6 = vault
            .cash_usd_e6
            .checked_add(proceeds)
            .ok_or(error!(SignalProofError::MathOverflow))?;
        vault.open_count = vault
            .open_count
            .checked_sub(1)
            .ok_or(error!(SignalProofError::MathOverflow))?;
        vault.closed_count = vault
            .closed_count
            .checked_add(1)
            .ok_or(error!(SignalProofError::MathOverflow))?;
        if pnl > 0 {
            vault.win_count = vault
                .win_count
                .checked_add(1)
                .ok_or(error!(SignalProofError::MathOverflow))?;
        }
        vault.realized_pnl_usd_e6 = vault
            .realized_pnl_usd_e6
            .checked_add(pnl)
            .ok_or(error!(SignalProofError::MathOverflow))?;

        emit!(TradeClosed {
            vault: vault.key(),
            index: trade_index,
            exit_price: exit.price,
            exit_publish_time: exit.publish_time,
            pnl_usd_e6: pnl,
            return_bps: settlement.return_bps,
            closed_by: closer,
        });
        Ok(())
    }
}

/// Rejects prices whose Pyth confidence interval exceeds `MAX_CONF_BPS` of the price.
fn check_confidence(price: i64, conf: u64) -> Result<()> {
    let price = u128::try_from(price).map_err(|_| error!(SignalProofError::InvalidPrice))?;
    let spread = u128::from(conf)
        .checked_mul(10_000)
        .ok_or(error!(SignalProofError::MathOverflow))?;
    let limit = price
        .checked_mul(MAX_CONF_BPS)
        .ok_or(error!(SignalProofError::MathOverflow))?;
    require!(spread <= limit, SignalProofError::PriceTooUncertain);
    Ok(())
}

/// Gross PnL in micro-USD before costs.
fn position_pnl(direction: u8, notional: i64, entry: i64, exit: i64) -> Result<i64> {
    require!(entry > 0 && exit > 0, SignalProofError::InvalidPrice);
    let delta = i128::from(exit)
        .checked_sub(i128::from(entry))
        .ok_or(error!(SignalProofError::MathOverflow))?;
    let signed_delta = if direction == DIRECTION_LONG {
        delta
    } else {
        delta
            .checked_neg()
            .ok_or(error!(SignalProofError::MathOverflow))?
    };
    let pnl = i128::from(notional)
        .checked_mul(signed_delta)
        .ok_or(error!(SignalProofError::MathOverflow))?
        .checked_div(i128::from(entry))
        .ok_or(error!(SignalProofError::MathOverflow))?;
    i64::try_from(pnl).map_err(|_| error!(SignalProofError::MathOverflow))
}

pub struct Settlement {
    /// Net PnL after costs, never below -notional.
    pub pnl: i64,
    /// Net return in basis points, consistent with `pnl`.
    pub return_bps: i64,
    pub cost: i64,
}

/// Net result of a position: gross PnL minus `PAPER_COST_BPS`, with the loss
/// capped at the notional (as if liquidated) so cash, PnL and return agree.
fn settle(direction: u8, notional: i64, entry: i64, exit: i64) -> Result<Settlement> {
    require!(notional > 0, SignalProofError::InvalidAmount);
    let gross = position_pnl(direction, notional, entry, exit)?;
    let cost = notional
        .checked_mul(PAPER_COST_BPS)
        .and_then(|v| v.checked_div(10_000))
        .ok_or(error!(SignalProofError::MathOverflow))?;
    let max_loss = notional
        .checked_neg()
        .ok_or(error!(SignalProofError::MathOverflow))?;
    let pnl = gross
        .checked_sub(cost)
        .ok_or(error!(SignalProofError::MathOverflow))?
        .max(max_loss);
    let return_bps = i128::from(pnl)
        .checked_mul(10_000)
        .and_then(|v| v.checked_div(i128::from(notional)))
        .ok_or(error!(SignalProofError::MathOverflow))?;
    Ok(Settlement {
        pnl,
        return_bps: i64::try_from(return_bps)
            .map_err(|_| error!(SignalProofError::MathOverflow))?,
        cost,
    })
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ExecuteArgs {
    pub evidence_hash: [u8; 32],
    pub archive_ref: String,
    pub feed_id: [u8; 32],
    pub direction: u8,
    pub notional_usd_e6: u64,
    pub horizon_secs: i64,
}

#[derive(Accounts)]
#[instruction(agent: Pubkey)]
pub struct CreateVault<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        init,
        payer = authority,
        space = 8 + Vault::INIT_SPACE,
        seeds = [b"vault", agent.as_ref()],
        bump
    )]
    pub vault: Account<'info, Vault>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(args: ExecuteArgs)]
pub struct ExecuteWithEvidence<'info> {
    #[account(mut)]
    pub agent: Signer<'info>,
    #[account(
        mut,
        seeds = [b"vault", agent.key().as_ref()],
        bump = vault.bump,
        has_one = agent @ SignalProofError::UnauthorizedAgent
    )]
    pub vault: Account<'info, Vault>,
    #[account(
        init,
        payer = agent,
        space = 8 + Trade::INIT_SPACE,
        seeds = [b"trade", vault.key().as_ref(), &vault.trade_count.to_le_bytes()],
        bump
    )]
    pub trade: Account<'info, Trade>,
    /// `init` fails if this PDA exists, which enforces one open position per asset.
    #[account(
        init,
        payer = agent,
        space = 8 + OpenPosition::INIT_SPACE,
        seeds = [b"open", vault.key().as_ref(), args.feed_id.as_ref()],
        bump
    )]
    pub open_position: Account<'info, OpenPosition>,
    pub price_update: Account<'info, PriceUpdateV2>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(trade_index: u64)]
pub struct CloseTrade<'info> {
    #[account(mut)]
    pub closer: Signer<'info>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(
        mut,
        seeds = [b"trade", vault.key().as_ref(), &trade_index.to_le_bytes()],
        bump = trade.bump,
        has_one = vault @ SignalProofError::VaultMismatch
    )]
    pub trade: Account<'info, Trade>,
    #[account(
        mut,
        seeds = [b"open", vault.key().as_ref(), trade.feed_id.as_ref()],
        bump = open_position.bump,
        constraint = open_position.trade_index == trade_index @ SignalProofError::TradeIndexMismatch,
        close = rent_receiver
    )]
    pub open_position: Account<'info, OpenPosition>,
    /// CHECK: only receives the rent of `open_position`; must be its original payer.
    #[account(mut, address = open_position.rent_payer @ SignalProofError::WrongRentReceiver)]
    pub rent_receiver: UncheckedAccount<'info>,
    pub price_update: Account<'info, PriceUpdateV2>,
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub authority: Pubkey,
    pub agent: Pubkey,
    #[max_len(32)]
    pub label: String,
    pub starting_cash_usd_e6: i64,
    pub cash_usd_e6: i64,
    pub trade_count: u64,
    pub open_count: u32,
    pub closed_count: u32,
    pub win_count: u32,
    pub realized_pnl_usd_e6: i64,
    pub created_at: i64,
    pub bump: u8,
}

/// Field order matters for the public verifier page: evidence_hash is read at
/// byte offset 48 (8 discriminator + 32 vault + 8 index).
#[account]
#[derive(InitSpace)]
pub struct Trade {
    pub vault: Pubkey,
    pub index: u64,
    pub evidence_hash: [u8; 32],
    #[max_len(96)]
    pub archive_ref: String,
    pub feed_id: [u8; 32],
    pub direction: u8,
    pub notional_usd_e6: i64,
    pub entry_price: i64,
    pub entry_exponent: i32,
    pub entry_publish_time: i64,
    pub opened_at: i64,
    pub opened_slot: u64,
    pub horizon_secs: i64,
    pub close_due: i64,
    pub status: u8,
    pub exit_price: i64,
    pub exit_publish_time: i64,
    pub pnl_usd_e6: i64,
    pub return_bps: i64,
    pub cost_usd_e6: i64,
    pub closed_by: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct OpenPosition {
    pub vault: Pubkey,
    pub feed_id: [u8; 32],
    pub trade_index: u64,
    pub rent_payer: Pubkey,
    pub bump: u8,
}

#[event]
pub struct TradeExecuted {
    pub vault: Pubkey,
    pub index: u64,
    pub evidence_hash: [u8; 32],
    pub feed_id: [u8; 32],
    pub direction: u8,
    pub notional_usd_e6: i64,
    pub entry_price: i64,
    pub entry_exponent: i32,
    pub opened_slot: u64,
    pub close_due: i64,
}

#[event]
pub struct TradeClosed {
    pub vault: Pubkey,
    pub index: u64,
    pub exit_price: i64,
    pub exit_publish_time: i64,
    pub pnl_usd_e6: i64,
    pub return_bps: i64,
    pub closed_by: Pubkey,
}

#[error_code]
pub enum SignalProofError {
    #[msg("Vault label is too long (max 32 bytes)")]
    LabelTooLong,
    #[msg("Amount must be positive and fit in i64")]
    InvalidAmount,
    #[msg("Archive reference is too long")]
    ArchiveRefTooLong,
    #[msg("Direction must be 0 (long) or 1 (short)")]
    InvalidDirection,
    #[msg("Horizon must be between 15 minutes and 7 days")]
    InvalidHorizon,
    #[msg("Signer is not this vault's agent")]
    UnauthorizedAgent,
    #[msg("Not enough paper cash in the vault")]
    InsufficientCash,
    #[msg("Pyth price must be positive")]
    InvalidPrice,
    #[msg("Trade does not belong to this vault")]
    VaultMismatch,
    #[msg("Trade index does not match")]
    TradeIndexMismatch,
    #[msg("Trade is already closed")]
    AlreadyClosed,
    #[msg("The trade horizon has not elapsed")]
    CloseTooEarly,
    #[msg("Pyth update is not fully verified")]
    InsufficientPythVerification,
    #[msg("Pyth price is outside the close window")]
    PriceOutsideCloseWindow,
    #[msg("Pyth confidence interval is wider than 2% of the price")]
    PriceTooUncertain,
    #[msg("Pyth feed exponent changed during the trade")]
    ExponentChanged,
    #[msg("Rent receiver must be the account that opened the position")]
    WrongRentReceiver,
    #[msg("Arithmetic overflow")]
    MathOverflow,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_gains_when_price_rises() {
        assert_eq!(
            position_pnl(DIRECTION_LONG, 1_000_000_000, 100, 110).unwrap(),
            100_000_000
        );
    }

    #[test]
    fn short_gains_when_price_falls() {
        assert_eq!(
            position_pnl(DIRECTION_SHORT, 1_000_000_000, 100, 90).unwrap(),
            100_000_000
        );
    }

    #[test]
    fn settle_charges_cost_and_reports_net_return() {
        // +10% gross on $1,000, minus 0.30% cost = +$97 = +970 bps.
        let s = settle(DIRECTION_LONG, 1_000_000_000, 100, 110).unwrap();
        assert_eq!(s.cost, 3_000_000);
        assert_eq!(s.pnl, 97_000_000);
        assert_eq!(s.return_bps, 970);
    }

    #[test]
    fn settle_caps_short_loss_and_return_together() {
        // Price 2.5x against a short: loss is capped at the notional, return at -100%.
        let s = settle(DIRECTION_SHORT, 1_000_000_000, 100, 250).unwrap();
        assert_eq!(s.pnl, -1_000_000_000);
        assert_eq!(s.return_bps, -10_000);
    }

    #[test]
    fn flat_trade_loses_only_the_cost() {
        let s = settle(DIRECTION_LONG, 1_000_000_000, 100, 100).unwrap();
        assert_eq!(s.pnl, -3_000_000);
        assert_eq!(s.return_bps, -30);
    }

    #[test]
    fn confidence_check_rejects_wide_intervals() {
        assert!(check_confidence(10_000, 200).is_ok()); // exactly 2%
        assert!(check_confidence(10_000, 201).is_err());
    }
}
