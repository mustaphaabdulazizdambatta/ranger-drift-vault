use anchor_lang::prelude::*;

/// Core vault state - tracks all assets, shares, and configuration
#[account]
pub struct VaultState {
    /// Vault manager / authority pubkey
    pub authority: Pubkey,            // 32
    /// Drift protocol subaccount used for trading
    pub drift_subaccount: Pubkey,     // 32
    /// Vault's USDC token account
    pub usdc_token_account: Pubkey,   // 32
    /// Total vault shares outstanding
    pub total_shares: u64,            // 8
    /// Total USDC assets under management
    pub total_assets: u64,            // 8
    /// Minimum deposit amount in USDC (6 decimals)
    pub min_deposit_amount: u64,      // 8
    /// Max leverage in basis points (e.g. 20000 = 2x)
    pub max_leverage_bps: u64,        // 8
    /// Performance fee in bps (e.g. 2000 = 20%)
    pub performance_fee_bps: u64,     // 8
    /// Management fee in bps annualized (e.g. 200 = 2%)
    pub management_fee_bps: u64,      // 8
    /// Lock period in seconds (7776000 = 90 days)
    pub lock_period_seconds: i64,     // 8
    /// High-water mark NAV per share (USDC * SHARE_PRECISION / total_shares)
    pub high_water_mark: u64,         // 8
    /// Whether vault is paused
    pub is_paused: bool,              // 1
    /// Last fee collection timestamp
    pub last_fee_collection: i64,     // 8
    /// PDA bump
    pub bump: u8,                     // 1
    /// Reserved for future use
    pub _reserved: [u8; 64],          // 64
}

impl VaultState {
    pub const LEN: usize = 8   // discriminator
        + 32 + 32 + 32         // pubkeys
        + 8 + 8 + 8 + 8        // amounts/shares
        + 8 + 8 + 8            // fees
        + 8 + 8 + 1 + 8 + 1   // lock, hwm, paused, fees, bump
        + 64;                  // reserved
}

/// Per-user position tracker
#[account]
pub struct UserPosition {
    /// User's wallet address
    pub user: Pubkey,                 // 32
    /// Vault this position belongs to
    pub vault: Pubkey,                // 32
    /// Shares held by this user
    pub shares: u64,                  // 8
    /// USDC deposited (not adjusted for gains)
    pub total_deposited: u64,         // 8
    /// Timestamp of most recent deposit (for lock check)
    pub deposit_timestamp: i64,       // 8
    /// PDA bump
    pub bump: u8,                     // 1
}

impl UserPosition {
    pub const LEN: usize = 8 + 32 + 32 + 8 + 8 + 8 + 1;
}

/// Pending withdrawal request
#[account]
pub struct WithdrawalRequest {
    pub user: Pubkey,                 // 32
    pub vault: Pubkey,                // 32
    pub shares: u64,                  // 8
    pub expected_usdc: u64,           // 8
    pub request_timestamp: i64,       // 8
    pub is_processed: bool,           // 1
    pub bump: u8,                     // 1
}

impl WithdrawalRequest {
    pub const LEN: usize = 8 + 32 + 32 + 8 + 8 + 8 + 1 + 1;
}

/// Initialization parameters
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct VaultInitParams {
    pub min_deposit_amount: u64,
    pub max_leverage: u64,
    pub performance_fee_bps: u64,
    pub management_fee_bps: u64,
}
