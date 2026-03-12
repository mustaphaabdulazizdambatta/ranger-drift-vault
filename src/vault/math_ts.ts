/**
 * TypeScript mirror of the on-chain math module
 * Used for off-chain calculations and tests
 */

const SHARE_PRECISION = BigInt(1_000_000);
const SECONDS_PER_YEAR = BigInt(31_536_000);

export function calculateSharesToMint(
  depositAmount: bigint,
  totalAssets: bigint,
  totalShares: bigint
): bigint {
  if (totalShares === 0n || totalAssets === 0n) {
    return depositAmount * SHARE_PRECISION;
  }
  return (depositAmount * totalShares) / totalAssets;
}

export function calculateAssetsForShares(
  shares: bigint,
  totalAssets: bigint,
  totalShares: bigint
): bigint {
  if (totalShares === 0n) throw new Error("Zero total shares");
  return (shares * totalAssets) / totalShares;
}

export function calculateManagementFee(
  totalAssets: bigint,
  feeBps: bigint,
  timeElapsedSeconds: bigint
): bigint {
  if (feeBps === 0n || timeElapsedSeconds <= 0n) return 0n;
  return (totalAssets * feeBps * timeElapsedSeconds) / (10_000n * SECONDS_PER_YEAR);
}

export function calculatePerformanceFee(
  profit: bigint,
  feeBps: bigint
): bigint {
  if (feeBps === 0n || profit === 0n) return 0n;
  return (profit * feeBps) / 10_000n;
}

export function calculateLeverage(
  perpSizeBase: bigint,
  solPrice: bigint,
  totalAssets: bigint,
  pricePrecision = BigInt(1_000_000)
): bigint {
  if (totalAssets === 0n) throw new Error("Zero assets");
  const perpNotional = (perpSizeBase * solPrice) / pricePrecision;
  return (perpNotional * 10_000n) / totalAssets;
}

export function navPerShare(totalAssets: bigint, totalShares: bigint): bigint {
  if (totalShares === 0n) return SHARE_PRECISION;
  return (totalAssets * SHARE_PRECISION) / totalShares;
}
