/**
 * Backtester: Delta-Neutral SOL Funding Rate Strategy
 *
 * Uses historical Drift funding rates and SOL prices to simulate
 * the strategy's performance over a given period.
 *
 * Data sources:
 *   - Drift historical funding: https://data.drift.trade/fundingRates
 *   - Historical SOL prices: Coingecko / Pyth historical
 */

export interface OHLCBar {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface FundingRateRecord {
  timestamp: number;
  marketIndex: number;
  fundingRate: number;  // hourly rate as decimal (e.g. 0.0001 = 0.01%)
}

export interface BacktestParams {
  initialCapitalUsdc: number;
  startTimestamp: number;
  endTimestamp: number;
  leverageBps: number;             // 10000 = 1x
  rebalanceThresholdBps: number;   // 200 = 2%
  performanceFeeBps: number;       // 2000 = 20%
  managementFeeBps: number;        // 200 = 2% annually
  minFundingRateBps: number;       // 100 = 1% annualized
  tradingFeesBps: number;          // 10 = 0.1% per trade
  slippageBps: number;             // 5 = 0.05%
}

export interface BacktestResult {
  finalNav: number;
  totalReturnPct: number;
  annualizedReturnPct: number;
  maxDrawdownPct: number;
  sharpeRatio: number;
  sortinRatio: number;
  totalFundingEarned: number;
  totalFeesPaid: number;
  numRebalances: number;
  periodDays: number;
  monthlyReturns: { month: string; returnPct: number }[];
  navHistory: { timestamp: number; nav: number }[];
}

export class Backtester {
  private params: BacktestParams;

  constructor(params: BacktestParams) {
    this.params = params;
  }

  /**
   * Run backtest on provided historical data
   */
  run(
    solPrices: OHLCBar[],
    fundingRates: FundingRateRecord[]
  ): BacktestResult {
    let nav = this.params.initialCapitalUsdc;
    let highWaterMark = nav;
    let maxDrawdown = 0;
    let totalFundingEarned = 0;
    let totalFeesPaid = 0;
    let numRebalances = 0;
    const navHistory: { timestamp: number; nav: number }[] = [];
    const dailyReturns: number[] = [];

    // Merge and sort price/funding data by timestamp
    const fundingMap = new Map<number, number>();
    for (const f of fundingRates) {
      // Bucket by hour
      const hourKey = Math.floor(f.timestamp / 3600_000) * 3600_000;
      fundingMap.set(hourKey, (fundingMap.get(hourKey) || 0) + f.fundingRate);
    }

    // Leverage ratio
    const leverageRatio = this.params.leverageBps / 10_000;

    // Position state
    let positionOpen = false;
    let spotSolBalance = 0;
    let perpShortBase = 0;
    let entryPrice = 0;
    let prevNav = nav;

    for (const bar of solPrices) {
      if (bar.timestamp < this.params.startTimestamp) continue;
      if (bar.timestamp > this.params.endTimestamp) break;

      const solPrice = bar.close;
      const hourKey = Math.floor(bar.timestamp / 3600_000) * 3600_000;
      const hourlyFunding = fundingMap.get(hourKey) || 0;
      const annualizedFunding = hourlyFunding * 24 * 365;

      // Decision: open position?
      if (!positionOpen) {
        if (annualizedFunding * 10_000 >= this.params.minFundingRateBps) {
          // Open position
          const spotUsdc = nav * 0.5 * leverageRatio;
          spotSolBalance = spotUsdc / solPrice;
          perpShortBase = spotSolBalance;
          entryPrice = solPrice;
          positionOpen = true;

          // Pay opening fees
          const openFee = (spotUsdc * 2) * (this.params.tradingFeesBps / 10_000);
          const slippage = (spotUsdc * 2) * (this.params.slippageBps / 10_000);
          nav -= openFee + slippage;
          totalFeesPaid += openFee + slippage;
        }
      } else {
        // Earn funding (shorts receive when funding is positive)
        const perpNotional = perpShortBase * solPrice;
        const fundingEarned = perpNotional * hourlyFunding;
        nav += fundingEarned;
        totalFundingEarned += fundingEarned;

        // Unrealized basis PnL: spot gains offset by perp losses (delta neutral)
        const spotPnl = (solPrice - entryPrice) * spotSolBalance;
        const perpPnl = (entryPrice - solPrice) * perpShortBase; // Short
        const basisPnl = spotPnl + perpPnl; // Should be near zero

        // Check if funding inverted → close
        if (annualizedFunding * 10_000 < -this.params.minFundingRateBps) {
          // Close position
          const closeFee = perpShortBase * solPrice * (this.params.tradingFeesBps / 10_000);
          nav += basisPnl - closeFee;
          totalFeesPaid += closeFee;
          nav += (spotSolBalance * solPrice); // Realize spot
          nav -= (spotSolBalance * entryPrice); // Subtract original cost
          spotSolBalance = 0;
          perpShortBase = 0;
          positionOpen = false;
          numRebalances++;
        }

        // Rebalance if delta drifts (simplified: price moved > threshold)
        const priceDriftBps = Math.abs((solPrice - entryPrice) / entryPrice) * 10_000;
        if (priceDriftBps > this.params.rebalanceThresholdBps) {
          const rebalanceFee = perpShortBase * solPrice * 0.0001;
          nav -= rebalanceFee;
          totalFeesPaid += rebalanceFee;
          entryPrice = solPrice;
          numRebalances++;
        }
      }

      // Management fee (daily pro-ration of annual fee)
      const dailyMgmtFee = nav * (this.params.managementFeeBps / 10_000) / 365;
      nav -= dailyMgmtFee;
      totalFeesPaid += dailyMgmtFee;

      // Update drawdown
      if (nav > highWaterMark) highWaterMark = nav;
      const drawdown = (highWaterMark - nav) / highWaterMark;
      if (drawdown > maxDrawdown) maxDrawdown = drawdown;

      // Daily return
      const dailyReturn = (nav - prevNav) / prevNav;
      dailyReturns.push(dailyReturn);
      prevNav = nav;

      navHistory.push({ timestamp: bar.timestamp, nav });
    }

    // Close any open position at end
    if (positionOpen && solPrices.length > 0) {
      const lastPrice = solPrices[solPrices.length - 1].close;
      const closingFee = perpShortBase * lastPrice * (this.params.tradingFeesBps / 10_000);
      const basisPnl =
        (lastPrice - entryPrice) * spotSolBalance +
        (entryPrice - lastPrice) * perpShortBase;
      nav += basisPnl - closingFee;
      totalFeesPaid += closingFee;
    }

    // Performance fee on profits
    const grossProfit = nav - this.params.initialCapitalUsdc;
    if (grossProfit > 0) {
      const perfFee = grossProfit * (this.params.performanceFeeBps / 10_000);
      nav -= perfFee;
      totalFeesPaid += perfFee;
    }

    // Calculate statistics
    const periodDays =
      (this.params.endTimestamp - this.params.startTimestamp) / (1000 * 60 * 60 * 24);
    const totalReturnPct = ((nav - this.params.initialCapitalUsdc) / this.params.initialCapitalUsdc) * 100;
    const annualizedReturnPct = (totalReturnPct / periodDays) * 365;

    const sharpeRatio = calculateSharpe(dailyReturns);
    const sortinRatio = calculateSortino(dailyReturns);

    const monthlyReturns = groupByMonth(navHistory);

    return {
      finalNav: nav,
      totalReturnPct,
      annualizedReturnPct,
      maxDrawdownPct: maxDrawdown * 100,
      sharpeRatio,
      sortinRatio,
      totalFundingEarned,
      totalFeesPaid,
      numRebalances,
      periodDays,
      monthlyReturns,
      navHistory,
    };
  }

  printReport(result: BacktestResult): void {
    console.log(`
╔══════════════════════════════════════════════╗
║     BACKTEST RESULTS: Delta-Neutral SOL      ║
╠══════════════════════════════════════════════╣
  Period:              ${result.periodDays.toFixed(0)} days
  Initial Capital:     $${this.params.initialCapitalUsdc.toLocaleString()}
  Final NAV:           $${result.finalNav.toLocaleString("en-US", { maximumFractionDigits: 2 })}
  Total Return:        ${result.totalReturnPct.toFixed(2)}%
  Annualized Return:   ${result.annualizedReturnPct.toFixed(2)}%
  Max Drawdown:        ${result.maxDrawdownPct.toFixed(2)}%
  Sharpe Ratio:        ${result.sharpeRatio.toFixed(3)}
  Sortino Ratio:       ${result.sortinRatio.toFixed(3)}
  Funding Earned:      $${result.totalFundingEarned.toFixed(2)}
  Fees Paid:           $${result.totalFeesPaid.toFixed(2)}
  Num Rebalances:      ${result.numRebalances}
╚══════════════════════════════════════════════╝

Monthly Returns:
${result.monthlyReturns
  .map((m) => `  ${m.month}: ${m.returnPct >= 0 ? "+" : ""}${m.returnPct.toFixed(2)}%`)
  .join("\n")}
    `);
  }
}

// ─── Statistics Helpers ───────────────────────────────────────────────────────

function calculateSharpe(
  dailyReturns: number[],
  riskFreeRateAnnual = 0.05
): number {
  if (dailyReturns.length < 2) return 0;
  const rfDaily = riskFreeRateAnnual / 365;
  const excessReturns = dailyReturns.map((r) => r - rfDaily);
  const mean = excessReturns.reduce((a, b) => a + b, 0) / excessReturns.length;
  const variance =
    excessReturns.reduce((a, b) => a + (b - mean) ** 2, 0) /
    (excessReturns.length - 1);
  const stddev = Math.sqrt(variance);
  return stddev === 0 ? 0 : (mean / stddev) * Math.sqrt(365);
}

function calculateSortino(
  dailyReturns: number[],
  riskFreeRateAnnual = 0.05
): number {
  if (dailyReturns.length < 2) return 0;
  const rfDaily = riskFreeRateAnnual / 365;
  const excessReturns = dailyReturns.map((r) => r - rfDaily);
  const mean = excessReturns.reduce((a, b) => a + b, 0) / excessReturns.length;
  const downside = excessReturns.filter((r) => r < 0);
  if (downside.length === 0) return Infinity;
  const downsideVariance =
    downside.reduce((a, b) => a + b ** 2, 0) / downside.length;
  const downsideStddev = Math.sqrt(downsideVariance);
  return downsideStddev === 0 ? 0 : (mean / downsideStddev) * Math.sqrt(365);
}

function groupByMonth(
  navHistory: { timestamp: number; nav: number }[]
): { month: string; returnPct: number }[] {
  const monthly = new Map<string, { start: number; end: number }>();
  for (const { timestamp, nav } of navHistory) {
    const d = new Date(timestamp);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    if (!monthly.has(key)) {
      monthly.set(key, { start: nav, end: nav });
    } else {
      monthly.get(key)!.end = nav;
    }
  }
  return Array.from(monthly.entries()).map(([month, { start, end }]) => ({
    month,
    returnPct: ((end - start) / start) * 100,
  }));
}
