import type { AuditStatus } from "../types/receipt.js";
import type { SignalResult } from "./types.js";

export interface AggregatedRisk {
  status: AuditStatus;
  scoreAutenticidade: number;
  risco: number;
  signals: SignalResult[];
}

export function aggregateRisk(signals: SignalResult[], transactionAt: string | null, now = new Date()): AggregatedRisk {
  // A single explicit security veto always takes precedence over the aggregate score.
  if (signals.some((signal) => signal.veto === true)) {
    return { status: "fraude", scoreAutenticidade: 5, risco: 95, signals };
  }

  // Noisy-OR: each signal contributes an independent weighted probability.
  // Layout evidence is discounted by 70% when the signed byte range is intact.
  const hasIntactSignature = signals.some((signal) =>
    signal.id === "binary_signature" && signal.passou &&
    signal.evidencia.includes("ByteRange começa em zero"));
  const complements = signals.map((signal) => {
    const layoutFactor = hasIntactSignature && signal.categoria === "layout" ? 0.3 : 1;
    const contribution = Math.max(0, Math.min(1, signal.peso * signal.scoreRisco * layoutFactor));
    return 1 - contribution;
  });
  const riskUnit = 1 - complements.reduce((product, value) => product * value, 1);
  // Keep the unrounded value for policy thresholds; rounding is display-only.
  const rawRisk = riskUnit * 100;
  const risco = Math.round(rawRisk);
  const scoreAutenticidade = Math.max(0, Math.min(100, Math.round(100 - rawRisk)));

  if (rawRisk > 60) return { status: "fraude", scoreAutenticidade, risco, signals };
  if (rawRisk >= 25) return { status: "revisao_manual", scoreAutenticidade, risco, signals };

  const transactionTime = transactionAt ? new Date(transactionAt).getTime() : Number.NaN;
  if (!Number.isFinite(transactionTime)) {
    return { status: "revisao_manual", scoreAutenticidade, risco, signals };
  }

  const ageMs = now.getTime() - transactionTime;
  // Future-dated operations are never auto-approved; they need a human check.
  if (ageMs < 0) return { status: "revisao_manual", scoreAutenticidade, risco, signals };
  if (ageMs > 48 * 60 * 60 * 1000) {
    return { status: "talao_antigo", scoreAutenticidade, risco, signals };
  }

  // Automatic approval is a forensic document decision, not proof of bank settlement.
  return { status: "aprovado", scoreAutenticidade, risco, signals };
}
