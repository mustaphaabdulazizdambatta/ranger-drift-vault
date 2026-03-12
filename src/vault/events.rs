use anchor_lang::prelude::*;

#[event]
pub struct VaultInitialized {
    pub vault: Pubkey,
    pub authority: Pubkey,
    pub timestamp: i64,
}

#[event]
pub struct DepositEvent {
    pub user: Pubkey,
    pub vault: Pubkey,
    pub amount: u64,
    pub shares_minted: u64,
    pub timestamp: i64,
}

#[event]
pub struct WithdrawalRequested {
    pub user: Pubkey,
    pub vault: Pubkey,
    pub shares: u64,
    pub expected_usdc: u64,
    pub timestamp: i64,
}

#[event]
pub struct RebalanceExecuted {
    pub vault: Pubkey,
    pub spot_amount: u64,
    pub perp_size: i64,
    pub leverage_bps: u64,
    pub timestamp: i64,
}

#[event]
pub struct FeesCollected {
    pub vault: Pubkey,
    pub management_fee: u64,
    pub performance_fee: u64,
    pub timestamp: i64,
}

#[event]
pub struct VaultPausedEvent {
    pub vault: Pubkey,
    pub timestamp: i64,
}
