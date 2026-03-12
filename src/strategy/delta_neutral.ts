/**
 * Ranger-Drift Delta-Neutral Strategy Engine
 * Off-chain keeper bot: monitors positions, rebalances, harvests funding
 *
 * Strategy: Cash-and-Carry / Delta-Neutral Basis Trade
 *   - Hold spot SOL (long) on Drift spot market
 *   - Short equivalent SOL perp on Drift perpetuals
 *   - Net delta ≈ 0 → price-neutral
 *   - Profit = funding rate (when longs pay shorts) + basis convergence
 */

import { PublicKey, Keypair } from "@solana/web3.js";
import {
  DriftClient,
  BN,
  PositionDirection,
  OrderType,
  PRICE_PRECISION,
} from "@drift-labs/sdk";
import * as fs from "fs";
import * as path from "path";

// ─── Config ──────────────────────────────────────────────────────────────────

export interface StrategyConfig {
  rpcUrl: string;
  vaultKeypairPath: string;
  vaultPda: string;
  maxLeverageBps: number;
  targetLeverageBps: number;
  rebalanceThresholdBps: number;
  minFundingRateBps: number;
  maxPositionUsdc: number;
  healthRateMin: number;
  dryRun: boolean;
}

const DEFAULT_CONFIG: StrategyConfig = {
  rpcUrl: process.env.RPC_URL || "https://api.mainnet-beta.solana.com",
  vaultKeypairPath: process.env.VAULT_KEYPAIR || "./keypair.json",
  vaultPda: process.env.VAULT_PDA || "",
  maxLeverageBps: 15_000,
  targetLeverageBps: 10_000,
  rebalanceThresholdBps: 200,
  minFundingRateBps: 100,
  maxPositionUsdc: 200_000,
  healthRateMin: 1.05,
  dryRun: process.env.DRY_RUN !== "false",
};

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PositionSnapshot {
  timestamp: number;
  spotSolBalance: number;
  perpShortSizeBase: number;
  delta: number;
  fundingRateHourly: number;
  fundingRateAnnualized: number;
  solPrice: number;
  unrealizedPnl: number;
  healthRate: number;
  navUsdc: number;
}

export interface RebalanceAction {
  type: "OPEN" | "CLOSE" | "ADJUST_PERP" | "ADJUST_SPOT" | "NONE";
  reason: string;
  perpAdjustment?: number;
}

// ─── Strategy Engine ─────────────────────────────────────────────────────────

export class DeltaNeutralStrategy {
  // Use definite assignment (!) — these are set in initialize() before any other method
  private driftClient!: DriftClient;
  private vaultKeypair!: Keypair;
  private config: StrategyConfig;
  private positionHistory: PositionSnapshot[] = [];

  constructor(config: Partial<StrategyConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  async initialize(): Promise<void> {
    const keypairData = JSON.parse(
      fs.readFileSync(this.config.vaultKeypairPath, "utf-8")
    );
    this.vaultKeypair = Keypair.fromSecretKey(Uint8Array.from(keypairData));

    // Drift SDK bundles its own @solana/web3.js — use dynamic import to avoid
    // "separate declarations of private property" conflict between the two copies
    const { Connection } = await import("@solana/web3.js");
    const conn = new Connection(this.config.rpcUrl, "confirmed");

    this.driftClient = new DriftClient({
      connection: conn as any,
      wallet: {
        publicKey: this.vaultKeypair.publicKey,
        signTransaction: async (tx: any) => { tx.sign(this.vaultKeypair); return tx; },
        signAllTransactions: async (txs: any[]) => {
          txs.forEach((tx) => tx.sign(this.vaultKeypair));
          return txs;
        },
      },
      programID: new PublicKey("dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH"),
      env: "mainnet-beta",
    });

    await this.driftClient.subscribe();
    console.log(
      `[Init] Strategy engine started. Wallet: ${this.vaultKeypair.publicKey.toBase58()}`
    );
  }

  // ─── Capture snapshot ────────────────────────────────────────────────────

  async captureSnapshot(): Promise<PositionSnapshot> {
    const user = this.driftClient.getUser();

    // getPerpMarketAccount can return undefined — guard it
    const perpMarket = this.driftClient.getPerpMarketAccount(0);
    if (!perpMarket) {
      throw new Error("SOL-PERP market (index 0) not found. Is DriftClient subscribed?");
    }

    const solPrice =
      Number(perpMarket.amm.historicalOracleData.lastOraclePrice) /
      Number(PRICE_PRECISION);

    // Spot SOL balance (market index 1 = SOL)
    const spotPosition = user.getSpotPosition(1);
    const spotSolBalance = spotPosition
      ? Number(spotPosition.scaledBalance) / 1e9
      : 0;

    // Perp short (market index 0 = SOL-PERP)
    const perpPosition = user.getPerpPosition(0);
    const perpShortBase = perpPosition
      ? Math.abs(Number(perpPosition.baseAssetAmount) / 1e9)
      : 0;

    // Funding rate
    const fundingRateHourly =
      Number(perpMarket.amm.lastFundingRate) / Number(PRICE_PRECISION);
    const fundingRateAnnualized = fundingRateHourly * 24 * 365;

    // Delta (should be ≈ 0)
    const delta = spotSolBalance - perpShortBase;

    // Unrealized PnL — read quoteAssetAmount directly to avoid calculateClaimablePnl
    // signature differences across SDK versions
    const unrealizedPnl = perpPosition
      ? Number(perpPosition.quoteAssetAmount) / 1e6
      : 0;

    // Health rate: SDK returns 0–100 integer
    const healthRate = user.getHealth() / 100;

    // NAV = USDC balance + spot SOL value + unrealized PnL
    const usdcPos = user.getSpotPosition(0);
    const usdcBalance = usdcPos ? Number(usdcPos.scaledBalance) / 1e6 : 0;
    const navUsdc = usdcBalance + spotSolBalance * solPrice + unrealizedPnl;

    const snapshot: PositionSnapshot = {
      timestamp: Date.now(),
      spotSolBalance,
      perpShortSizeBase: perpShortBase,
      delta,
      fundingRateHourly,
      fundingRateAnnualized,
      solPrice,
      unrealizedPnl,
      healthRate,
      navUsdc,
    };

    this.positionHistory.push(snapshot);
    this.persistSnapshot(snapshot);
    return snapshot;
  }

  // ─── Decision engine ─────────────────────────────────────────────────────

  assessRebalanceNeeded(snapshot: PositionSnapshot): RebalanceAction {
    if (snapshot.healthRate < this.config.healthRateMin) {
      return {
        type: "CLOSE",
        reason: `Health rate ${snapshot.healthRate.toFixed(3)} below minimum ${this.config.healthRateMin}. Emergency close.`,
      };
    }

    if (snapshot.spotSolBalance === 0 && snapshot.perpShortSizeBase === 0) {
      if (snapshot.fundingRateAnnualized * 10_000 < this.config.minFundingRateBps) {
        return {
          type: "NONE",
          reason: `Funding ${(snapshot.fundingRateAnnualized * 100).toFixed(2)}% below minimum. Waiting.`,
        };
      }
      return {
        type: "OPEN",
        reason: `Funding ${(snapshot.fundingRateAnnualized * 100).toFixed(2)}% above minimum. Opening position.`,
      };
    }

    const avgSize = (snapshot.spotSolBalance + snapshot.perpShortSizeBase) / 2;
    if (avgSize > 0) {
      const deltaBps = Math.abs(snapshot.delta / avgSize) * 10_000;
      if (deltaBps > this.config.rebalanceThresholdBps) {
        return {
          type: "ADJUST_PERP",
          reason: `Delta drift ${deltaBps.toFixed(0)} bps exceeds ${this.config.rebalanceThresholdBps}. Rebalancing.`,
          perpAdjustment: -snapshot.delta * 1e9,
        };
      }
    }

    if (snapshot.fundingRateAnnualized * 10_000 < -this.config.minFundingRateBps) {
      return {
        type: "CLOSE",
        reason: `Funding inverted: ${(snapshot.fundingRateAnnualized * 100).toFixed(2)}%. Closing.`,
      };
    }

    return { type: "NONE", reason: "Position healthy. No action needed." };
  }

  // ─── Execution ───────────────────────────────────────────────────────────

  async executeAction(
    action: RebalanceAction,
    snapshot: PositionSnapshot
  ): Promise<string | null> {
    if (action.type === "NONE") {
      console.log(`[Strategy] ${action.reason}`);
      return null;
    }
    if (this.config.dryRun) {
      console.log(`[DryRun] ${action.type} — ${action.reason}`);
      return "DRY_RUN_TX";
    }
    console.log(`[Execute] ${action.type}: ${action.reason}`);
    switch (action.type) {
      case "OPEN":        return this.openPosition(snapshot);
      case "CLOSE":       return this.closePosition(snapshot);
      case "ADJUST_PERP": return this.adjustPerp(action.perpAdjustment ?? 0);
      default:            return null;
    }
  }

  private async openPosition(snapshot: PositionSnapshot): Promise<string> {
    const spotUsdc = Math.min(
      snapshot.navUsdc * 0.45,
      this.config.maxPositionUsdc * 0.5
    );
    const solToBuy = spotUsdc / snapshot.solPrice;
    const baseUnits = new BN(Math.floor(solToBuy * 1e9));

    await this.driftClient.placeSpotOrder({
      orderType: OrderType.MARKET,
      marketIndex: 1,
      direction: PositionDirection.LONG,
      baseAssetAmount: baseUnits,
    });

    const txSig = await this.driftClient.placePerpOrder({
      orderType: OrderType.MARKET,
      marketIndex: 0,
      direction: PositionDirection.SHORT,
      baseAssetAmount: baseUnits,
      reduceOnly: false,
    });

    console.log(`[Open] ${solToBuy.toFixed(4)} SOL spot long + perp short`);
    return txSig;
  }

  private async closePosition(snapshot: PositionSnapshot): Promise<string> {
    let txSig = "";
    if (snapshot.perpShortSizeBase > 0) {
      txSig = await this.driftClient.placePerpOrder({
        orderType: OrderType.MARKET,
        marketIndex: 0,
        direction: PositionDirection.LONG,
        baseAssetAmount: new BN(Math.floor(snapshot.perpShortSizeBase * 1e9)),
        reduceOnly: true,
      });
    }
    if (snapshot.spotSolBalance > 0.001) {
      await this.driftClient.placeSpotOrder({
        orderType: OrderType.MARKET,
        marketIndex: 1,
        direction: PositionDirection.SHORT,
        baseAssetAmount: new BN(Math.floor(snapshot.spotSolBalance * 1e9)),
        reduceOnly: true,
      });
    }
    console.log("[Close] Position closed.");
    return txSig;
  }

  private async adjustPerp(adjustmentBase: number): Promise<string> {
    const abs = Math.abs(adjustmentBase);
    const direction =
      adjustmentBase < 0 ? PositionDirection.SHORT : PositionDirection.LONG;
    return this.driftClient.placePerpOrder({
      orderType: OrderType.MARKET,
      marketIndex: 0,
      direction,
      baseAssetAmount: new BN(Math.floor(abs)),
      reduceOnly: direction === PositionDirection.LONG,
    });
  }

  // ─── Main loop ───────────────────────────────────────────────────────────

  async runLoop(intervalMs = 60_000): Promise<void> {
    console.log(
      `[Loop] Starting. Interval: ${intervalMs / 1000}s | DryRun: ${this.config.dryRun}`
    );
    while (true) {
      try {
        const snapshot = await this.captureSnapshot();
        this.logSnapshot(snapshot);
        const action = this.assessRebalanceNeeded(snapshot);
        await this.executeAction(action, snapshot);
        this.writeMetrics(snapshot);
      } catch (err) {
        console.error("[Error]", err);
      }
      await sleep(intervalMs);
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private logSnapshot(s: PositionSnapshot): void {
    console.log(`
[Snapshot] ${new Date(s.timestamp).toISOString()}
  SOL Price:      $${s.solPrice.toFixed(2)}
  Spot SOL:       ${s.spotSolBalance.toFixed(4)} SOL
  Perp Short:     ${s.perpShortSizeBase.toFixed(4)} SOL
  Delta:          ${s.delta.toFixed(6)} SOL
  Funding (ann):  ${(s.fundingRateAnnualized * 100).toFixed(2)}%
  Health Rate:    ${s.healthRate.toFixed(3)}
  Unrealized PnL: $${s.unrealizedPnl.toFixed(2)}
  NAV:            $${s.navUsdc.toFixed(2)}`);
  }

  private persistSnapshot(snapshot: PositionSnapshot): void {
    fs.mkdirSync("logs", { recursive: true });
    fs.appendFileSync(
      path.join("logs", "snapshots.jsonl"),
      JSON.stringify(snapshot) + "\n"
    );
  }

  private writeMetrics(snapshot: PositionSnapshot): void {
    const avgSize =
      (snapshot.spotSolBalance + snapshot.perpShortSizeBase) / 2;
    fs.mkdirSync("logs", { recursive: true });
    fs.writeFileSync(
      path.join("logs", "metrics.json"),
      JSON.stringify(
        {
          ...snapshot,
          fundingRateAnnualizedPct: snapshot.fundingRateAnnualized * 100,
          deltaAbsBps:
            avgSize > 0 ? Math.abs(snapshot.delta / avgSize) * 10_000 : 0,
        },
        null,
        2
      )
    );
  }

  async cleanup(): Promise<void> {
    await this.driftClient.unsubscribe();
  }
}

// ─── APY estimator ───────────────────────────────────────────────────────────

export function estimateApy(
  snapshots: PositionSnapshot[],
  _initialNav: number
): { estimatedApyPct: number; fundingContributionPct: number; periodDays: number } {
  if (snapshots.length < 2)
    return { estimatedApyPct: 0, fundingContributionPct: 0, periodDays: 0 };
  const first = snapshots[0];
  const last = snapshots[snapshots.length - 1];
  const periodDays =
    (last.timestamp - first.timestamp) / (1000 * 60 * 60 * 24);
  if (periodDays < 1)
    return { estimatedApyPct: 0, fundingContributionPct: 0, periodDays };
  const totalReturn = (last.navUsdc - first.navUsdc) / first.navUsdc;
  const annualizedReturn = (totalReturn / periodDays) * 365;
  const avgFunding =
    snapshots.reduce((s, x) => s + x.fundingRateAnnualized, 0) /
    snapshots.length;
  return {
    estimatedApyPct: annualizedReturn * 100,
    fundingContributionPct: avgFunding * 100,
    periodDays,
  };
}

// ─── Entry point ─────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const strategy = new DeltaNeutralStrategy({
    dryRun: process.env.DRY_RUN !== "false",
  });
  await strategy.initialize();
  process.on("SIGINT", async () => {
    console.log("\n[Shutdown] Cleaning up...");
    await strategy.cleanup();
    process.exit(0);
  });
  await strategy.runLoop(60_000);
}

if (require.main === module) {
  main().catch(console.error);
}
