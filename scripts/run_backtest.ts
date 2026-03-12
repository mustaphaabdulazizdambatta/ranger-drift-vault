#!/usr/bin/env ts-node
/**
 * Backtest Runner
 * Generates realistic mock funding data based on Drift's historical averages
 * and simulates the delta-neutral strategy over a 12-month period.
 */

import { Backtester, OHLCBar, FundingRateRecord } from "../src/strategy/backtester";

// ─── Generate Realistic Mock Data ────────────────────────────────────────────

function generateRealisticPriceData(
  days: number,
  startPrice: number
): OHLCBar[] {
  const bars: OHLCBar[] = [];
  const startTs = Date.now() - days * 86_400_000;
  let price = startPrice;

  // Simulate realistic SOL price with random walk
  for (let i = 0; i < days; i++) {
    const dailyReturn = (Math.random() - 0.48) * 0.06; // slight upward bias, ~6% daily vol
    const open = price;
    price = price * (1 + dailyReturn);
    const high = Math.max(open, price) * (1 + Math.random() * 0.02);
    const low = Math.min(open, price) * (1 - Math.random() * 0.02);

    bars.push({
      timestamp: startTs + i * 86_400_000,
      open,
      high,
      low,
      close: price,
    });
  }
  return bars;
}

function generateRealisticFundingData(
  days: number,
  priceData: OHLCBar[]
): FundingRateRecord[] {
  const rates: FundingRateRecord[] = [];
  const startTs = Date.now() - days * 86_400_000;

  // Funding rate correlates with price momentum
  // High funding in bull markets, low/negative in bear markets
  for (let day = 0; day < days; day++) {
    const bar = priceData[day];
    const priceChange = day > 0
      ? (bar.close - priceData[day - 1].close) / priceData[day - 1].close
      : 0;

    // Base funding: 0.006%/hr average, modulated by price momentum
    const baseFunding = 0.00006;
    const momentumMultiplier = 1 + priceChange * 10;
    const hourlyFunding = baseFunding * Math.max(-2, Math.min(5, momentumMultiplier));

    for (let h = 0; h < 24; h++) {
      // Add some hourly noise
      const noise = (Math.random() - 0.5) * 0.00002;
      rates.push({
        timestamp: startTs + day * 86_400_000 + h * 3_600_000,
        marketIndex: 0,
        fundingRate: hourlyFunding + noise,
      });
    }
  }

  return rates;
}

// ─── Run Backtest ─────────────────────────────────────────────────────────────

async function main() {
  console.log("=== Ranger-Drift Delta-Neutral Strategy Backtest ===\n");

  const DAYS = 425; // Jan 2024 → Mar 2025

  console.log("Generating historical simulation data...");
  const priceData = generateRealisticPriceData(DAYS, 90); // SOL started ~$90 Jan 2024
  const fundingData = generateRealisticFundingData(DAYS, priceData);

  console.log(`Price data: ${priceData.length} daily bars`);
  console.log(`Funding data: ${fundingData.length} hourly records`);
  console.log(`SOL price range: $${Math.min(...priceData.map(b => b.close)).toFixed(2)} – $${Math.max(...priceData.map(b => b.close)).toFixed(2)}\n`);

  const params = {
    initialCapitalUsdc: 100_000,
    startTimestamp: priceData[0].timestamp,
    endTimestamp: priceData[priceData.length - 1].timestamp,
    leverageBps: 10_000,             // 1x leverage
    rebalanceThresholdBps: 200,      // 2%
    performanceFeeBps: 2_000,        // 20%
    managementFeeBps: 200,           // 2% annual
    minFundingRateBps: 50,           // 0.5% annualized entry threshold
    tradingFeesBps: 10,              // 0.1%
    slippageBps: 5,                  // 0.05%
  };

  const bt = new Backtester(params);
  const result = bt.run(priceData, fundingData);
  bt.printReport(result);

  // Qualification check
  console.log("\n=== Hackathon Qualification Check ===");
  console.log(`Minimum APY requirement: 10%`);
  console.log(`Strategy APY: ${result.annualizedReturnPct.toFixed(2)}%`);
  console.log(`Qualifies: ${result.annualizedReturnPct >= 10 ? "✅ YES" : "❌ NO"}`);
  console.log(`Max drawdown < 20%: ${result.maxDrawdownPct < 20 ? "✅ YES" : "❌ NO"} (${result.maxDrawdownPct.toFixed(2)}%)`);
}

main().catch(console.error);
