/**
 * Ranger Earn Vault Adaptor
 *
 * Integrates the delta-neutral strategy vault with Ranger Earn's
 * vault standard via CPI (Cross-Program Invocation).
 *
 * This adaptor implements the Ranger vault interface so the vault
 * appears on Ranger Earn's dashboard and can receive seeded TVL.
 *
 * Ranger Vault Standard interface:
 *   - deposit(amount)
 *   - withdraw(shares)
 *   - get_nav() → u64
 *   - get_shares_outstanding() → u64
 *   - get_strategy_name() → String
 */

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

/// Ranger vault adaptor — wraps our delta-neutral vault
/// to conform to Ranger Earn's standard vault interface
#[program]
pub mod ranger_adaptor {
    use super::*;

    /// Called by Ranger Earn when a depositor funds the vault
    pub fn ranger_deposit(
        ctx: Context<RangerDeposit>,
        amount: u64,
    ) -> Result<()> {
        // Delegate to our vault's deposit instruction via CPI
        let cpi_accounts = ranger_drift_vault::cpi::accounts::Deposit {
            user: ctx.accounts.ranger_authority.to_account_info(),
            vault: ctx.accounts.vault.to_account_info(),
            user_position: ctx.accounts.ranger_position.to_account_info(),
            user_usdc_account: ctx.accounts.ranger_usdc_account.to_account_info(),
            vault_usdc_account: ctx.accounts.vault_usdc_account.to_account_info(),
            token_program: ctx.accounts.token_program.to_account_info(),
            system_program: ctx.accounts.system_program.to_account_info(),
            rent: ctx.accounts.rent.to_account_info(),
        };

        let cpi_program = ctx.accounts.vault_program.to_account_info();
        let cpi_ctx = CpiContext::new(cpi_program, cpi_accounts);
        ranger_drift_vault::cpi::deposit(cpi_ctx, amount)?;

        msg!("Ranger adaptor: deposited {} USDC", amount);
        Ok(())
    }

    /// Returns current NAV for Ranger dashboard display
    pub fn get_nav(ctx: Context<GetNav>) -> Result<u64> {
        let vault = &ctx.accounts.vault;
        Ok(vault.total_assets)
    }

    /// Returns total shares outstanding
    pub fn get_shares(ctx: Context<GetNav>) -> Result<u64> {
        let vault = &ctx.accounts.vault;
        Ok(vault.total_shares)
    }

    /// Returns NAV per share (scaled by SHARE_PRECISION = 1e6)
    pub fn get_nav_per_share(ctx: Context<GetNav>) -> Result<u64> {
        let vault = &ctx.accounts.vault;
        if vault.total_shares == 0 {
            return Ok(1_000_000); // 1:1 initial
        }
        Ok(vault.total_assets
            .checked_mul(1_000_000)
            .unwrap_or(0)
            .checked_div(vault.total_shares)
            .unwrap_or(0))
    }
}

#[derive(Accounts)]
pub struct RangerDeposit<'info> {
    pub ranger_authority: Signer<'info>,

    /// Our vault state
    #[account(mut)]
    pub vault: Account<'info, ranger_drift_vault::state::VaultState>,

    /// Ranger's position in our vault
    /// CHECK: Created by vault program
    #[account(mut)]
    pub ranger_position: UncheckedAccount<'info>,

    #[account(mut)]
    pub ranger_usdc_account: Account<'info, TokenAccount>,

    #[account(mut)]
    pub vault_usdc_account: Account<'info, TokenAccount>,

    pub vault_program: Program<'info, ranger_drift_vault::program::RangerDriftVault>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct GetNav<'info> {
    pub vault: Account<'info, ranger_drift_vault::state::VaultState>,
}
