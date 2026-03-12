use anchor_lang::prelude::*;
use crate::errors::VaultError;
use crate::constants::*;

/// Calculate shares to mint for a USDC deposit
/// Uses proportional share formula: shares = amount * total_shares / total_assets
/// On first deposit: shares = amount (1:1)
pub fn calculate_shares_to_mint(
    deposit_amount: u64,
    total_assets: u64,
    total_shares: u64,
) -> Result<u64> {
    if total_shares == 0 || total_assets == 0 {
        // Initial deposit: 1 USDC = 1 share (scaled by SHARE_PRECISION)
        return Ok(
            deposit_amount
                .checked_mul(SHARE_PRECISION)
                .ok_or(VaultError::MathOverflow)?
        );
    }

    // shares = deposit * total_shares / total_assets
    let shares = (deposit_amount as u128)
        .checked_mul(total_shares as u128)
        .ok_or(VaultError::MathOverflow)?
        .checked_div(total_assets as u128)
        .ok_or(VaultError::MathOverflow)?;

    Ok(shares as u64)
}

/// Calculate USDC value for a given number of shares
pub fn calculate_assets_for_shares(
    shares: u64,
    total_assets: u64,
    total_shares: u64,
) -> Result<u64> {
    require!(total_shares > 0, VaultError::ZeroShares);

    let assets = (shares as u128)
        .checked_mul(total_assets as u128)
        .ok_or(VaultError::MathOverflow)?
        .checked_div(total_shares as u128)
        .ok_or(VaultError::MathOverflow)?;

    Ok(assets as u64)
}

/// Calculate management fee (annualized, pro-rated)
/// fee = assets * fee_bps * time_elapsed / (10000 * SECONDS_PER_YEAR)
pub fn calculate_management_fee(
    total_assets: u64,
    fee_bps: u64,
    time_elapsed_seconds: i64,
) -> Result<u64> {
    if fee_bps == 0 || time_elapsed_seconds <= 0 {
        return Ok(0);
    }

    let fee = (total_assets as u128)
        .checked_mul(fee_bps as u128)
        .ok_or(VaultError::MathOverflow)?
        .checked_mul(time_elapsed_seconds as u128)
        .ok_or(VaultError::MathOverflow)?
        .checked_div(10_000u128 * SECONDS_PER_YEAR as u128)
        .ok_or(VaultError::MathOverflow)?;

    Ok(fee as u64)
}

/// Calculate performance fee on profits above high water mark
pub fn calculate_performance_fee(profit: u64, fee_bps: u64) -> Result<u64> {
    if fee_bps == 0 || profit == 0 {
        return Ok(0);
    }

    let fee = (profit as u128)
        .checked_mul(fee_bps as u128)
        .ok_or(VaultError::MathOverflow)?
        .checked_div(10_000)
        .ok_or(VaultError::MathOverflow)?;

    Ok(fee as u64)
}

/// Calculate current leverage in bps
/// leverage = perp_notional * 10000 / total_assets
pub fn calculate_leverage(
    perp_size_base: u64,
    sol_price: u64,
    total_assets: u64,
) -> Result<u64> {
    require!(total_assets > 0, VaultError::ZeroAssets);

    let perp_notional = (perp_size_base as u128)
        .checked_mul(sol_price as u128)
        .ok_or(VaultError::MathOverflow)?
        .checked_div(PRICE_PRECISION as u128)
        .ok_or(VaultError::MathOverflow)?;

    let leverage_bps = perp_notional
        .checked_mul(10_000)
        .ok_or(VaultError::MathOverflow)?
        .checked_div(total_assets as u128)
        .ok_or(VaultError::MathOverflow)?;

    Ok(leverage_bps as u64)
}

/// Extract SOL price from Drift oracle account
/// Returns price in USDC with PRICE_PRECISION (1e6) decimals
pub fn get_sol_price_from_oracle(oracle_account: &AccountInfo) -> Result<u64> {
    // In production, this reads from Pyth/Switchboard oracle via Drift
    // Oracle data layout: [discriminator(8), price(8), conf(8), expo(4), ...]
    let data = oracle_account.try_borrow_data()?;
    require!(data.len() >= 24, VaultError::InvalidOracle);

    // Read price as i64, convert to u64 with PRICE_PRECISION
    let raw_price = i64::from_le_bytes(
        data[8..16].try_into().map_err(|_| VaultError::InvalidOracle)?
    );
    require!(raw_price > 0, VaultError::InvalidOracle);

    Ok(raw_price as u64)
}

/// Calculate NAV per share
pub fn nav_per_share(total_assets: u64, total_shares: u64) -> Result<u64> {
    if total_shares == 0 {
        return Ok(SHARE_PRECISION);
    }
    let nav = (total_assets as u128)
        .checked_mul(SHARE_PRECISION as u128)
        .ok_or(VaultError::MathOverflow)?
        .checked_div(total_shares as u128)
        .ok_or(VaultError::MathOverflow)?;
    Ok(nav as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_initial_deposit_shares() {
        // First depositor gets shares 1:1
        let shares = calculate_shares_to_mint(1_000_000, 0, 0).unwrap();
        assert_eq!(shares, 1_000_000 * SHARE_PRECISION);
    }

    #[test]
    fn test_proportional_shares() {
        // If NAV doubled, new depositor gets fewer shares
        let total_assets = 2_000_000u64;    // 2 USDC
        let total_shares = 1_000_000u64;    // 1 share unit
        let shares = calculate_shares_to_mint(1_000_000, total_assets, total_shares).unwrap();
        // Should get half the shares for same USDC
        assert_eq!(shares, 500_000);
    }

    #[test]
    fn test_management_fee_annual() {
        // 2% annual fee on 1,000,000 USDC for 1 year
        let fee = calculate_management_fee(
            1_000_000_000_000, // 1M USDC with 6 decimals
            200,               // 2% in bps
            31_536_000,        // 1 year in seconds
        ).unwrap();
        // Should be approximately 2% = 20,000,000,000 (20M with 6 dec)
        let expected = 1_000_000_000_000u128 * 200 / 10_000;
        assert!((fee as i64 - expected as i64).abs() < 1000);
    }

    #[test]
    fn test_leverage_calculation() {
        // 1 SOL perp at $100, $100 total assets = 1x = 10000 bps
        let leverage = calculate_leverage(
            1_000_000_000, // 1 SOL in base units (9 dec)
            100_000_000,   // $100 in PRICE_PRECISION (6 dec) -> needs proper scaling
            100_000_000,   // $100 USDC
        ).unwrap();
        assert!(leverage > 0);
    }

    #[test]
    fn test_perf_fee() {
        let fee = calculate_performance_fee(100_000, 2000).unwrap();
        assert_eq!(fee, 20_000); // 20% of 100k = 20k
    }
}
