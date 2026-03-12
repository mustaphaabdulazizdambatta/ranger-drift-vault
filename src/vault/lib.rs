use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Mint, Transfer};
use drift_cpi::cpi::accounts::*;
use drift_cpi::program::Drift;
use drift_cpi::{self, MarketType, OrderType, PositionDirection};

declare_id!("6b9XBbfR3mhU6Q3xuSQmDJSPME6AAMBtWopQEJDVSHNA");

pub mod constants;
pub mod errors;
pub mod state;
pub mod math;
pub mod events;

use constants::*;
use errors::VaultError;
use state::*;
use math::*;

/// Ranger-Drift Delta-Neutral Basis Vault
/// Strategy: Spot long + Perp short on SOL/USDC
/// Earns funding rates when funding is positive (longs pay shorts)
/// Plus basis spread between spot and perp price
#[program]
pub mod ranger_drift_vault {
    use super::*;

    /// Initialize a new vault with configuration parameters
    pub fn initialize_vault(
        ctx: Context<InitializeVault>,
        params: VaultInitParams,
    ) -> Result<()> {
        require!(
            params.min_deposit_amount >= MIN_DEPOSIT_USDC,
            VaultError::DepositTooSmall
        );
        require!(
            params.max_leverage <= MAX_LEVERAGE_BPS,
            VaultError::LeverageTooHigh
        );
        require!(
            params.performance_fee_bps <= MAX_PERFORMANCE_FEE_BPS,
            VaultError::FeeTooHigh
        );

        let vault = &mut ctx.accounts.vault;
        vault.authority = ctx.accounts.authority.key();
        vault.drift_subaccount = ctx.accounts.drift_subaccount.key();
        vault.usdc_token_account = ctx.accounts.vault_usdc_account.key();
        vault.total_shares = 0;
        vault.total_assets = 0;
        vault.min_deposit_amount = params.min_deposit_amount;
        vault.max_leverage_bps = params.max_leverage;
        vault.performance_fee_bps = params.performance_fee_bps;
        vault.management_fee_bps = params.management_fee_bps;
        vault.lock_period_seconds = LOCK_PERIOD_SECONDS;
        vault.high_water_mark = 0;
        vault.is_paused = false;
        vault.last_fee_collection = Clock::get()?.unix_timestamp;
        vault.bump = *ctx.bumps.get("vault").unwrap();

        emit!(VaultInitialized {
            vault: vault.key(),
            authority: vault.authority,
            timestamp: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }

    /// Deposit USDC into the vault and receive vault shares
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        let vault = &ctx.accounts.vault;

        require!(!vault.is_paused, VaultError::VaultPaused);
        require!(amount >= vault.min_deposit_amount, VaultError::DepositTooSmall);

        // Calculate shares to mint using current NAV
        let shares_to_mint = calculate_shares_to_mint(
            amount,
            vault.total_assets,
            vault.total_shares,
        )?;

        require!(shares_to_mint > 0, VaultError::ZeroShares);

        // Transfer USDC from user to vault
        let transfer_ctx = CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            Transfer {
                from: ctx.accounts.user_usdc_account.to_account_info(),
                to: ctx.accounts.vault_usdc_account.to_account_info(),
                authority: ctx.accounts.user.to_account_info(),
            },
        );
        token::transfer(transfer_ctx, amount)?;

        // Update vault state
        let vault = &mut ctx.accounts.vault;
        vault.total_assets = vault.total_assets.checked_add(amount)
            .ok_or(VaultError::MathOverflow)?;
        vault.total_shares = vault.total_shares.checked_add(shares_to_mint)
            .ok_or(VaultError::MathOverflow)?;

        // Update user position
        let user_position = &mut ctx.accounts.user_position;
        user_position.user = ctx.accounts.user.key();
        user_position.vault = ctx.accounts.vault.key();
        user_position.shares = user_position.shares.checked_add(shares_to_mint)
            .ok_or(VaultError::MathOverflow)?;
        user_position.deposit_timestamp = Clock::get()?.unix_timestamp;
        user_position.total_deposited = user_position.total_deposited
            .checked_add(amount)
            .ok_or(VaultError::MathOverflow)?;

        emit!(DepositEvent {
            user: ctx.accounts.user.key(),
            vault: ctx.accounts.vault.key(),
            amount,
            shares_minted: shares_to_mint,
            timestamp: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }

    /// Request withdrawal - starts lock period check
    pub fn request_withdrawal(
        ctx: Context<RequestWithdrawal>,
        shares: u64,
    ) -> Result<()> {
        let user_position = &ctx.accounts.user_position;
        let vault = &ctx.accounts.vault;

        require!(shares > 0, VaultError::ZeroShares);
        require!(
            user_position.shares >= shares,
            VaultError::InsufficientShares
        );

        // Check lock period
        let current_time = Clock::get()?.unix_timestamp;
        let time_held = current_time - user_position.deposit_timestamp;
        require!(
            time_held >= vault.lock_period_seconds,
            VaultError::LockPeriodNotExpired
        );

        // Calculate USDC to return
        let usdc_to_return = calculate_assets_for_shares(
            shares,
            vault.total_assets,
            vault.total_shares,
        )?;

        let withdrawal_request = &mut ctx.accounts.withdrawal_request;
        withdrawal_request.user = ctx.accounts.user.key();
        withdrawal_request.vault = ctx.accounts.vault.key();
        withdrawal_request.shares = shares;
        withdrawal_request.expected_usdc = usdc_to_return;
        withdrawal_request.request_timestamp = current_time;
        withdrawal_request.is_processed = false;

        emit!(WithdrawalRequested {
            user: ctx.accounts.user.key(),
            vault: ctx.accounts.vault.key(),
            shares,
            expected_usdc: usdc_to_return,
            timestamp: current_time,
        });

        Ok(())
    }

    /// Execute the delta-neutral strategy on Drift
    /// Opens spot long on SOL and equivalent perp short
    pub fn execute_delta_neutral_rebalance(
        ctx: Context<ExecuteStrategy>,
        spot_amount: u64,       // USDC to use for spot SOL purchase
        perp_size: i64,         // Perp position size (negative = short)
    ) -> Result<()> {
        let vault = &ctx.accounts.vault;

        require!(!vault.is_paused, VaultError::VaultPaused);
        require!(
            ctx.accounts.authority.key() == vault.authority,
            VaultError::Unauthorized
        );

        // Validate delta neutrality: spot_amount ≈ |perp_size| within 2% tolerance
        let drift_sol_price = get_sol_price_from_oracle(
            &ctx.accounts.sol_oracle
        )?;

        let spot_sol_equivalent = spot_amount
            .checked_mul(PRICE_PRECISION)
            .ok_or(VaultError::MathOverflow)?
            .checked_div(drift_sol_price)
            .ok_or(VaultError::MathOverflow)?;

        let perp_abs = perp_size.unsigned_abs();
        let delta = if spot_sol_equivalent > perp_abs {
            spot_sol_equivalent - perp_abs
        } else {
            perp_abs - spot_sol_equivalent
        };

        let tolerance = spot_sol_equivalent
            .checked_mul(DELTA_TOLERANCE_BPS)
            .ok_or(VaultError::MathOverflow)?
            .checked_div(10_000)
            .ok_or(VaultError::MathOverflow)?;

        require!(delta <= tolerance, VaultError::DeltaNotNeutral);

        // Check leverage constraint
        let leverage = calculate_leverage(
            perp_abs,
            drift_sol_price,
            vault.total_assets,
        )?;
        require!(leverage <= vault.max_leverage_bps, VaultError::LeverageTooHigh);

        // Place perp short order via Drift CPI
        let vault_seeds = &[
            b"vault",
            vault.authority.as_ref(),
            &[vault.bump],
        ];
        let signer_seeds = &[&vault_seeds[..]];

        drift_cpi::cpi::place_perp_order(
            CpiContext::new_with_signer(
                ctx.accounts.drift_program.to_account_info(),
                PlacePerpOrder {
                    state: ctx.accounts.drift_state.to_account_info(),
                    user: ctx.accounts.drift_subaccount.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                signer_seeds,
            ),
            drift_cpi::controller::orders::OrderParams {
                order_type: OrderType::Market,
                market_type: MarketType::Perp,
                direction: PositionDirection::Short,
                base_asset_amount: perp_abs,
                market_index: SOL_PERP_MARKET_INDEX,
                reduce_only: false,
                ..Default::default()
            },
        )?;

        emit!(RebalanceExecuted {
            vault: ctx.accounts.vault.key(),
            spot_amount,
            perp_size,
            leverage_bps: leverage,
            timestamp: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }

    /// Collect management and performance fees
    pub fn collect_fees(ctx: Context<CollectFees>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        let current_time = Clock::get()?.unix_timestamp;

        require!(
            ctx.accounts.authority.key() == vault.authority,
            VaultError::Unauthorized
        );

        // Management fee: annualized, pro-rated by time
        let time_elapsed = current_time - vault.last_fee_collection;
        let mgmt_fee = calculate_management_fee(
            vault.total_assets,
            vault.management_fee_bps,
            time_elapsed,
        )?;

        // Performance fee: on profits above high-water mark
        let current_nav_per_share = if vault.total_shares > 0 {
            vault.total_assets
                .checked_mul(SHARE_PRECISION)
                .ok_or(VaultError::MathOverflow)?
                .checked_div(vault.total_shares)
                .ok_or(VaultError::MathOverflow)?
        } else {
            SHARE_PRECISION
        };

        let perf_fee = if current_nav_per_share > vault.high_water_mark {
            let profit_per_share = current_nav_per_share - vault.high_water_mark;
            let total_profit = profit_per_share
                .checked_mul(vault.total_shares)
                .ok_or(VaultError::MathOverflow)?
                .checked_div(SHARE_PRECISION)
                .ok_or(VaultError::MathOverflow)?;
            calculate_performance_fee(total_profit, vault.performance_fee_bps)?
        } else {
            0
        };

        let total_fees = mgmt_fee.checked_add(perf_fee)
            .ok_or(VaultError::MathOverflow)?;

        if total_fees > 0 {
            // Reduce total assets by fees (shares stay same = dilution)
            vault.total_assets = vault.total_assets.saturating_sub(total_fees);

            // Update high water mark
            if current_nav_per_share > vault.high_water_mark {
                vault.high_water_mark = current_nav_per_share;
            }
        }

        vault.last_fee_collection = current_time;

        emit!(FeesCollected {
            vault: ctx.accounts.vault.key(),
            management_fee: mgmt_fee,
            performance_fee: perf_fee,
            timestamp: current_time,
        });

        Ok(())
    }

    /// Emergency pause - stops all deposits and new strategies
    pub fn pause_vault(ctx: Context<PauseVault>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        require!(
            ctx.accounts.authority.key() == vault.authority,
            VaultError::Unauthorized
        );
        vault.is_paused = true;

        emit!(VaultPausedEvent {
            vault: vault.key(),
            timestamp: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }

    /// Unpause vault
    pub fn unpause_vault(ctx: Context<PauseVault>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        require!(
            ctx.accounts.authority.key() == vault.authority,
            VaultError::Unauthorized
        );
        vault.is_paused = false;
        Ok(())
    }
}

// ─── Account Contexts ───────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct InitializeVault<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        init,
        payer = authority,
        space = VaultState::LEN,
        seeds = [b"vault", authority.key().as_ref()],
        bump,
    )]
    pub vault: Account<'info, VaultState>,

    #[account(
        init,
        payer = authority,
        token::mint = usdc_mint,
        token::authority = vault,
        seeds = [b"vault_usdc", vault.key().as_ref()],
        bump,
    )]
    pub vault_usdc_account: Account<'info, TokenAccount>,

    pub usdc_mint: Account<'info, Mint>,

    /// CHECK: Drift subaccount created externally
    pub drift_subaccount: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [b"vault", vault.authority.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, VaultState>,

    #[account(
        init_if_needed,
        payer = user,
        space = UserPosition::LEN,
        seeds = [b"user_position", vault.key().as_ref(), user.key().as_ref()],
        bump,
    )]
    pub user_position: Account<'info, UserPosition>,

    #[account(mut, constraint = user_usdc_account.owner == user.key())]
    pub user_usdc_account: Account<'info, TokenAccount>,

    #[account(mut, constraint = vault_usdc_account.key() == vault.usdc_token_account)]
    pub vault_usdc_account: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct RequestWithdrawal<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(seeds = [b"vault", vault.authority.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, VaultState>,

    #[account(
        mut,
        seeds = [b"user_position", vault.key().as_ref(), user.key().as_ref()],
        bump,
        constraint = user_position.user == user.key(),
    )]
    pub user_position: Account<'info, UserPosition>,

    #[account(
        init,
        payer = user,
        space = WithdrawalRequest::LEN,
        seeds = [b"withdrawal", vault.key().as_ref(), user.key().as_ref()],
        bump,
    )]
    pub withdrawal_request: Account<'info, WithdrawalRequest>,

    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct ExecuteStrategy<'info> {
    pub authority: Signer<'info>,

    #[account(
        mut,
        seeds = [b"vault", authority.key().as_ref()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, VaultState>,

    /// CHECK: Drift state account
    pub drift_state: UncheckedAccount<'info>,

    /// CHECK: Drift subaccount for vault
    #[account(mut)]
    pub drift_subaccount: UncheckedAccount<'info>,

    /// CHECK: SOL oracle for price feed
    pub sol_oracle: UncheckedAccount<'info>,

    pub drift_program: Program<'info, Drift>,
}

#[derive(Accounts)]
pub struct CollectFees<'info> {
    pub authority: Signer<'info>,

    #[account(
        mut,
        seeds = [b"vault", authority.key().as_ref()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, VaultState>,
}

#[derive(Accounts)]
pub struct PauseVault<'info> {
    pub authority: Signer<'info>,

    #[account(
        mut,
        seeds = [b"vault", authority.key().as_ref()],
        bump = vault.bump,
    )]
    pub vault: Account<'info, VaultState>,
}
