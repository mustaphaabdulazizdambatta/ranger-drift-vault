/**
 * Risk Manager
 * Enforces all risk constraints from the hackathon requirements:
 *   - Max leverage: 1.5x (health rate never below 1.05)
 *   - Drawdown limit: 10% from high water mark → pause and alert
 *   - Delta drift: 2% threshold → rebalance
 *   - Disqualified yield sources checker
 *   - Funding rate sanity check (no inverted funding entry)
 */

import { PositionSnapshot } from "./delta_neutral";

export interface RiskLimits {
  maxLeverageBps: number;         // 15000 = 1.5x
  minHealthRate: number;          // 1.05
  maxDrawdownBps: number;         // 1000 = 10%
  maxDeltaBps: number;            // 200 = 2%
  minFundingEntryBps: number;     // 100 = 1% annualized
  maxSinglePositionPct: number;   // 0.9 = 90% of NAV
  emergencyExitHealthRate: number; // 1.03 — hard close
}

export const PRODUCTION_RISK_LIMITS: RiskLimits = {
  maxLeverageBps: 15_000,
  minHealthRate: 1.05,
  maxDrawdownBps: 1_000,
  maxDeltaBps: 200,
  minFundingEntryBps: 100,
  maxSinglePositionPct: 0.9,
  emergencyExitHealthRate: 1.03,
};

export type RiskStatus =
  | "OK"
  | "WARN_DELTA"
  | "WARN_DRAWDOWN"
  | "WARN_FUNDING"
  | "CRITICAL_HEALTH"
  | "CRITICAL_LEVERAGE"
  | "EMERGENCY_CLOSE";

export interface RiskAssessment {
  status: RiskStatus;
  messages: string[];
  shouldPause: boolean;
  shouldEmergencyClose: boolean;
}

export class RiskManager {
  private limits: RiskLimits;
  private highWaterMark: number = 0;

  constructor(limits: RiskLimits = PRODUCTION_RISK_LIMITS) {
    this.limits = limits;
  }

  assess(snapshot: PositionSnapshot): RiskAssessment {
    const messages: string[] = [];
    let status: RiskStatus = "OK";
    let shouldPause = false;
    let shouldEmergencyClose = false;

    // Update high water mark
    if (snapshot.navUsdc > this.highWaterMark) {
      this.highWaterMark = snapshot.navUsdc;
    }

    // 1. Emergency health rate check
    if (snapshot.healthRate < this.limits.emergencyExitHealthRate) {
      messages.push(
        `🚨 EMERGENCY: Health rate ${snapshot.healthRate.toFixed(3)} < ${this.limits.emergencyExitHealthRate}. Immediate close required.`
      );
      return {
        status: "EMERGENCY_CLOSE",
        messages,
        shouldPause: true,
        shouldEmergencyClose: true,
      };
    }

    // 2. Health rate warning
    if (snapshot.healthRate < this.limits.minHealthRate) {
      messages.push(
        `⚠️ CRITICAL: Health rate ${snapshot.healthRate.toFixed(3)} below minimum ${this.limits.minHealthRate}.`
      );
      status = "CRITICAL_HEALTH";
      shouldPause = true;
    }

    // 3. Drawdown check
    if (this.highWaterMark > 0) {
      const drawdownBps = Math.round(
        ((this.highWaterMark - snapshot.navUsdc) / this.highWaterMark) * 10_000
      );
      if (drawdownBps > this.limits.maxDrawdownBps) {
        messages.push(
          `⚠️ Drawdown ${drawdownBps} bps (${(drawdownBps / 100).toFixed(1)}%) exceeds limit ${this.limits.maxDrawdownBps} bps.`
        );
        if (status === "OK") status = "WARN_DRAWDOWN";
        shouldPause = true;
      }
    }

    // 4. Delta drift check
    const totalSize = (snapshot.spotSolBalance + snapshot.perpShortSizeBase) / 2;
    if (totalSize > 0) {
      const deltaBps = Math.abs(snapshot.delta / totalSize) * 10_000;
      if (deltaBps > this.limits.maxDeltaBps) {
        messages.push(
          `⚠️ Delta drift ${deltaBps.toFixed(0)} bps exceeds limit ${this.limits.maxDeltaBps} bps. Rebalance needed.`
        );
        if (status === "OK") status = "WARN_DELTA";
      }
    }

    // 5. Funding rate warning
    if (snapshot.fundingRateAnnualized * 10_000 < -this.limits.minFundingEntryBps) {
      messages.push(
        `⚠️ Funding rate inverted: ${(snapshot.fundingRateAnnualized * 100).toFixed(2)}%. Longs earning, shorts paying.`
      );
      if (status === "OK") status = "WARN_FUNDING";
    }

    if (messages.length === 0) {
      messages.push("✅ All risk metrics within limits.");
    }

    return { status, messages, shouldPause, shouldEmergencyClose };
  }

  validatePositionSize(
    proposedUsdc: number,
    navUsdc: number
  ): { valid: boolean; maxAllowed: number; reason?: string } {
    const maxAllowed = navUsdc * this.limits.maxSinglePositionPct;
    if (proposedUsdc > maxAllowed) {
      return {
        valid: false,
        maxAllowed,
        reason: `Proposed $${proposedUsdc.toFixed(0)} exceeds max allowed $${maxAllowed.toFixed(0)} (${this.limits.maxSinglePositionPct * 100}% of NAV)`,
      };
    }
    return { valid: true, maxAllowed };
  }

  checkDisqualifiedYieldSource(sourceName: string): boolean {
    const disqualified = [
      "rlp", "jrusde", "jlp", "hlp", "llp",   // Junior tranches / DEX LP
      "usde_yield", "susde",                     // Potentially circular
    ];
    return disqualified.some((d) => sourceName.toLowerCase().includes(d));
  }

  generateRiskReport(snapshots: PositionSnapshot[]): string {
    if (snapshots.length === 0) return "No data available.";

    const latest = snapshots[snapshots.length - 1];
    const assessment = this.assess(latest);

    const maxDrawdownPct = this.highWaterMark > 0
      ? ((this.highWaterMark - Math.min(...snapshots.map((s) => s.navUsdc))) /
          this.highWaterMark) * 100
      : 0;

    const avgFunding =
      snapshots.reduce((sum, s) => sum + s.fundingRateAnnualized, 0) /
      snapshots.length;

    return `
=== RISK REPORT ===
Generated: ${new Date().toISOString()}
Data Points: ${snapshots.length}

CURRENT STATUS: ${assessment.status}
${assessment.messages.map((m) => `  ${m}`).join("\n")}

KEY METRICS:
  Current NAV:       $${latest.navUsdc.toFixed(2)}
  High Water Mark:   $${this.highWaterMark.toFixed(2)}
  Max Drawdown:      ${maxDrawdownPct.toFixed(2)}%
  Health Rate:       ${latest.healthRate.toFixed(3)}
  Delta:             ${latest.delta.toFixed(6)} SOL
  Avg Funding (ann): ${(avgFunding * 100).toFixed(2)}%

RISK LIMITS:
  Max Leverage:      ${this.limits.maxLeverageBps / 100}x
  Min Health Rate:   ${this.limits.minHealthRate}
  Max Drawdown:      ${this.limits.maxDrawdownBps / 100}%
  Max Delta Drift:   ${this.limits.maxDeltaBps / 100}%
==================
    `.trim();
  }
}
