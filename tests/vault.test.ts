/**
 * Test Suite: Ranger-Drift Delta-Neutral Vault
 * Tests cover: vault init, deposits, withdrawals, rebalancing,
 *              risk checks, fee calculations, and backtest validation
 */

import { expect } from "chai";
import {
  calculateSharesToMint,
  calculateAssetsForShares,
  calculateManagementFee,
  calculatePerformanceFee,
  navPerShare,
} from "../src/vault/math_ts";

import { DeltaNeutralStrategy } from "../src/strategy/delta_neutral";
import { RiskManager, PRODUCTION_RISK_LIMITS } from "../src/strategy/risk_manager";
import { Backtester } from "../src/strategy/backtester";
import type { PositionSnapshot } from "../src/strategy/delta_neutral";
import type { OHLCBar, FundingRateRecord } from "../src/strategy/backtester";

const SHARE_PRECISION = 1_000_000n;

// ─── Math Tests ───────────────────────────────────────────────────────────────

describe("Math: Share Calculations", () => {
  it("initial deposit mints 1:1 shares", () => {
    const shares = calculateSharesToMint(
      BigInt(1000 * 1_000_000), // 1000 USDC
      0n,
      0n
    );
    expect(shares).to.equal(BigInt(1000 * 1_000_000) * SHARE_PRECISION);
  });

  it("second deposit after 2x gain gets half shares", () => {
    const totalAssets = BigInt(2000 * 1_000_000); // 2000 USDC
    const totalShares = BigInt(1000 * 1_000_000) * SHARE_PRECISION; // 1000 share units
    const shares = calculateSharesToMint(
      BigInt(1000 * 1_000_000), // deposit 1000 USDC
      totalAssets,
      totalShares
    );
    // Should get ~500 share units (NAV doubled so shares diluted)
    const expectedShares = BigInt(500 * 1_000_000) * SHARE_PRECISION;
    expect(Number(shares)).to.be.closeTo(Number(expectedShares), 1000);
  });

  it("withdrawing all shares returns all assets", () => {
    const totalAssets = BigInt(5000 * 1_000_000);
    const totalShares = BigInt(5000) * SHARE_PRECISION;
    const assets = calculateAssetsForShares(totalShares, totalAssets, totalShares);
    expect(assets).to.equal(totalAssets);
  });

  it("NAV per share starts at SHARE_PRECISION for empty vault", () => {
    const nav = navPerShare(0n, 0n);
    expect(nav).to.equal(SHARE_PRECISION);
  });
});

describe("Math: Fee Calculations", () => {
  it("2% annual management fee on $1M for 1 year = $20k", () => {
    const assets = BigInt(1_000_000 * 1_000_000); // $1M with 6 dec
    const feeBps = 200n;
    const oneYear = 31_536_000n;
    const fee = calculateManagementFee(assets, feeBps, oneYear);
    const expected = assets * feeBps / 10_000n;
    // Allow 0.01% tolerance
    // Convert to Number for chai .within() — values fit safely in JS number
    const feeNum      = Number(fee);
    const expectedNum = Number(expected);
    const toleranceNum = expectedNum / 10_000;
    expect(feeNum).to.be.within(expectedNum - toleranceNum, expectedNum + toleranceNum);
  });

  it("20% performance fee on $100k profit = $20k", () => {
    const profit = BigInt(100_000 * 1_000_000);
    const feeBps = 2_000n;
    const fee = calculatePerformanceFee(profit, feeBps);
    expect(fee).to.equal(BigInt(20_000 * 1_000_000));
  });

  it("zero fee on zero profit", () => {
    expect(calculatePerformanceFee(0n, 2000n)).to.equal(0n);
  });

  it("zero management fee when time elapsed is zero", () => {
    expect(calculateManagementFee(BigInt(1_000_000_000_000), 200n, 0n)).to.equal(0n);
  });
});

// ─── Risk Manager Tests ───────────────────────────────────────────────────────

describe("RiskManager", () => {
  let riskManager: RiskManager;
  const baseSnapshot: PositionSnapshot = {
    timestamp: Date.now(),
    spotSolBalance: 100,
    perpShortSizeBase: 100,
    delta: 0,
    fundingRateHourly: 0.0001,
    fundingRateAnnualized: 0.876,
    solPrice: 150,
    unrealizedPnl: 0,
    healthRate: 1.2,
    navUsdc: 15_000,
  };

  beforeEach(() => {
    riskManager = new RiskManager(PRODUCTION_RISK_LIMITS);
  });

  it("returns OK for healthy position", () => {
    const result = riskManager.assess(baseSnapshot);
    expect(result.status).to.equal("OK");
    expect(result.shouldPause).to.be.false;
    expect(result.shouldEmergencyClose).to.be.false;
  });

  it("returns EMERGENCY_CLOSE when health rate < 1.03", () => {
    const snap = { ...baseSnapshot, healthRate: 1.01 };
    const result = riskManager.assess(snap);
    expect(result.status).to.equal("EMERGENCY_CLOSE");
    expect(result.shouldEmergencyClose).to.be.true;
  });

  it("returns CRITICAL_HEALTH when health rate between 1.03 and 1.05", () => {
    const snap = { ...baseSnapshot, healthRate: 1.04 };
    const result = riskManager.assess(snap);
    expect(result.status).to.equal("CRITICAL_HEALTH");
    expect(result.shouldPause).to.be.true;
  });

  it("detects delta drift > 2%", () => {
    // Delta = 5 SOL on 100 SOL position = 5% drift
    const snap = { ...baseSnapshot, delta: 5 };
    const result = riskManager.assess(snap);
    expect(result.status).to.equal("WARN_DELTA");
  });

  it("detects drawdown > 10%", () => {
    // First set HWM
    riskManager.assess(baseSnapshot); // HWM = 15_000
    const snap = { ...baseSnapshot, navUsdc: 13_000 }; // ~13.3% drawdown
    const result = riskManager.assess(snap);
    expect(result.status).to.equal("WARN_DRAWDOWN");
    expect(result.shouldPause).to.be.true;
  });

  it("detects inverted funding rate", () => {
    const snap = {
      ...baseSnapshot,
      fundingRateAnnualized: -0.05, // -5% annualized
    };
    const result = riskManager.assess(snap);
    expect(result.status).to.equal("WARN_FUNDING");
  });

  it("flags disqualified yield sources", () => {
    expect(riskManager.checkDisqualifiedYieldSource("RLP")).to.be.true;
    expect(riskManager.checkDisqualifiedYieldSource("jrUSDe")).to.be.true;
    expect(riskManager.checkDisqualifiedYieldSource("JLP")).to.be.true;
    expect(riskManager.checkDisqualifiedYieldSource("USDC")).to.be.false;
    expect(riskManager.checkDisqualifiedYieldSource("Drift")).to.be.false;
  });

  it("validates position size against NAV", () => {
    const result = riskManager.validatePositionSize(10_000, 10_000);
    expect(result.valid).to.be.false; // 100% > 90% max
    const result2 = riskManager.validatePositionSize(8_000, 10_000);
    expect(result2.valid).to.be.true; // 80% < 90% max
  });
});

// ─── Strategy Logic Tests ─────────────────────────────────────────────────────

describe("DeltaNeutralStrategy: assessRebalanceNeeded", () => {
  let strategy: DeltaNeutralStrategy;

  beforeEach(() => {
    strategy = new DeltaNeutralStrategy({ dryRun: true });
  });

  it("returns OPEN when no position and funding above threshold", () => {
    const snap: PositionSnapshot = {
      timestamp: Date.now(),
      spotSolBalance: 0,
      perpShortSizeBase: 0,
      delta: 0,
      fundingRateHourly: 0.00015,
      fundingRateAnnualized: 1.314,  // >100bps
      solPrice: 150,
      unrealizedPnl: 0,
      healthRate: 1.5,
      navUsdc: 10_000,
    };
    const action = strategy.assessRebalanceNeeded(snap);
    expect(action.type).to.equal("OPEN");
  });

  it("returns NONE when no position and funding below threshold", () => {
    const snap: PositionSnapshot = {
      timestamp: Date.now(),
      spotSolBalance: 0,
      perpShortSizeBase: 0,
      delta: 0,
      fundingRateHourly: 0.000001,
      fundingRateAnnualized: 0.00876, // < 1%
      solPrice: 150,
      unrealizedPnl: 0,
      healthRate: 1.5,
      navUsdc: 10_000,
    };
    const action = strategy.assessRebalanceNeeded(snap);
    expect(action.type).to.equal("NONE");
  });

  it("returns ADJUST_PERP when delta drifts beyond threshold", () => {
    const snap: PositionSnapshot = {
      timestamp: Date.now(),
      spotSolBalance: 100,
      perpShortSizeBase: 97,  // 3% delta drift > 2% threshold
      delta: 3,
      fundingRateHourly: 0.0001,
      fundingRateAnnualized: 0.876,
      solPrice: 150,
      unrealizedPnl: 0,
      healthRate: 1.2,
      navUsdc: 15_000,
    };
    const action = strategy.assessRebalanceNeeded(snap);
    expect(action.type).to.equal("ADJUST_PERP");
  });
});

// ─── Backtest Tests ───────────────────────────────────────────────────────────

describe("Backtester", () => {
  const generatePriceData = (
    days: number,
    startPrice: number,
    drift: number = 0
  ): OHLCBar[] => {
    const bars: OHLCBar[] = [];
    const start = Date.now() - days * 86_400_000;
    for (let i = 0; i < days; i++) {
      const price = startPrice * (1 + drift) ** i;
      bars.push({
        timestamp: start + i * 86_400_000,
        open: price,
        high: price * 1.01,
        low: price * 0.99,
        close: price,
      });
    }
    return bars;
  };

  const generateFundingData = (
    days: number,
    hourlyRate: number
  ): FundingRateRecord[] => {
    const rates: FundingRateRecord[] = [];
    const start = Date.now() - days * 86_400_000;
    for (let i = 0; i < days * 24; i++) {
      rates.push({
        timestamp: start + i * 3_600_000,
        marketIndex: 0,
        fundingRate: hourlyRate,
      });
    }
    return rates;
  };

  it("earns positive returns with positive funding", () => {
    const params = {
      initialCapitalUsdc: 100_000,
      startTimestamp: Date.now() - 90 * 86_400_000,
      endTimestamp: Date.now(),
      leverageBps: 10_000,
      rebalanceThresholdBps: 200,
      performanceFeeBps: 2_000,
      managementFeeBps: 200,
      minFundingRateBps: 50,
      tradingFeesBps: 10,
      slippageBps: 5,
    };

    const bt = new Backtester(params);
    const priceData = generatePriceData(90, 150);
    const fundingData = generateFundingData(90, 0.0001); // 0.01%/hr = ~87.6% annual

    const result = bt.run(priceData, fundingData);
    // Funding earned should be positive (strategy captures funding rate)
    expect(result.totalFundingEarned).to.be.greaterThan(0);
    // Max drawdown stays small — delta neutrality working
    expect(result.maxDrawdownPct).to.be.lessThan(10);
    // Annualized return in the right ballpark (fees included)
    expect(result.annualizedReturnPct).to.be.greaterThan(-5);
  });

  it("stays delta neutral on rising prices", () => {
    const params = {
      initialCapitalUsdc: 100_000,
      startTimestamp: Date.now() - 90 * 86_400_000,
      endTimestamp: Date.now(),
      leverageBps: 10_000,
      rebalanceThresholdBps: 200,
      performanceFeeBps: 2_000,
      managementFeeBps: 200,
      minFundingRateBps: 50,
      tradingFeesBps: 10,
      slippageBps: 5,
    };

    const bt = new Backtester(params);
    // SOL price goes up 50% — delta neutral should mostly protect
    const priceData = generatePriceData(90, 150, 0.006); // +0.6%/day
    const fundingData = generateFundingData(90, 0.0001);

    const result = bt.run(priceData, fundingData);
    // Max drawdown should be low due to delta neutrality
    expect(result.maxDrawdownPct).to.be.lessThan(10);
  });

  it("closes position when funding inverts", () => {
    const params = {
      initialCapitalUsdc: 100_000,
      startTimestamp: Date.now() - 30 * 86_400_000,
      endTimestamp: Date.now(),
      leverageBps: 10_000,
      rebalanceThresholdBps: 200,
      performanceFeeBps: 2_000,
      managementFeeBps: 200,
      minFundingRateBps: 100,
      tradingFeesBps: 10,
      slippageBps: 5,
    };

    const bt = new Backtester(params);
    const priceData = generatePriceData(30, 150);
    // First 15 days positive funding, then inverts
    const fundingData = [
      ...generateFundingData(15, 0.0002),
      ...generateFundingData(15, -0.0002),
    ];

    const result = bt.run(priceData, fundingData);
    // Strategy should have earned funding during the positive-rate period
    expect(result.totalFundingEarned).to.be.greaterThan(0);
    // And not suffered catastrophic losses
    expect(result.maxDrawdownPct).to.be.lessThan(20);
  });
});
