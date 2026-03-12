/// USDC decimals = 6, so 1 USDC = 1_000_000
pub const USDC_DECIMALS: u64 = 1_000_000;

/// Minimum deposit: 10 USDC
pub const MIN_DEPOSIT_USDC: u64 = 10 * USDC_DECIMALS;

/// Maximum leverage in bps: 1.5x = 15000
pub const MAX_LEVERAGE_BPS: u64 = 15_000;

/// Max performance fee: 30%
pub const MAX_PERFORMANCE_FEE_BPS: u64 = 3_000;

/// Lock period: 90 days in seconds
pub const LOCK_PERIOD_SECONDS: i64 = 90 * 24 * 60 * 60;

/// Drift price precision (1e6)
pub const PRICE_PRECISION: u64 = 1_000_000;

/// Share precision for NAV calculation
pub const SHARE_PRECISION: u64 = 1_000_000;

/// Seconds per year (365 days)
pub const SECONDS_PER_YEAR: i64 = 31_536_000;

/// Delta tolerance for delta-neutral check: 2% = 200 bps
pub const DELTA_TOLERANCE_BPS: u64 = 200;

/// SOL perpetual market index on Drift
pub const SOL_PERP_MARKET_INDEX: u16 = 0;

/// SOL spot market index on Drift
pub const SOL_SPOT_MARKET_INDEX: u16 = 1;

/// USDC spot market index on Drift
pub const USDC_SPOT_MARKET_INDEX: u16 = 0;

/// Health rate minimum (1.05 * 1e6)
pub const MIN_HEALTH_RATE: u64 = 1_050_000;

/// Seeding withdrawal trigger: 80% of seeded value
pub const SEEDING_WITHDRAWAL_THRESHOLD_BPS: u64 = 8_000;

/// Target APY minimum for seeding eligibility: 10%
pub const MIN_APY_BPS: u64 = 1_000;
