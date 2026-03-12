use anchor_lang::prelude::*;

#[error_code]
pub enum VaultError {
    #[msg("Deposit amount below minimum")]
    DepositTooSmall,

    #[msg("Leverage exceeds maximum allowed")]
    LeverageTooHigh,

    #[msg("Performance fee exceeds maximum allowed")]
    FeeTooHigh,

    #[msg("Vault is currently paused")]
    VaultPaused,

    #[msg("Shares calculated as zero")]
    ZeroShares,

    #[msg("Total assets are zero")]
    ZeroAssets,

    #[msg("Insufficient shares for withdrawal")]
    InsufficientShares,

    #[msg("Lock period has not expired yet")]
    LockPeriodNotExpired,

    #[msg("Arithmetic overflow")]
    MathOverflow,

    #[msg("Caller is not authorized")]
    Unauthorized,

    #[msg("Position is not delta-neutral within tolerance")]
    DeltaNotNeutral,

    #[msg("Invalid oracle account or data")]
    InvalidOracle,

    #[msg("Health rate below minimum required")]
    HealthRateTooLow,

    #[msg("Strategy yield source is disqualified")]
    DisqualifiedYieldSource,

    #[msg("Invalid market index")]
    InvalidMarketIndex,
}
