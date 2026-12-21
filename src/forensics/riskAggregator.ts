import type { AuditStatus } from "../types/receipt.js";
import type { SignalResult } from "./types.js";

export interface AggregatedRisk {
  status: AuditStatus;
  scoreAutenticidade: number;
  risco: number;
  signals: SignalResult[];
}

const REQUIRED_SIGNALS = [
  "binary_signature",
  "pdf_structure",
  "pdf_content_stream",
  "angola_business_invariants",
  "global_duplicate",
] as const;

function hasVerifiedBankSignature(signals: SignalResult[]): boolean {
  const signature = signals.find((signal) => signal.id === "binary_signature");
  // ByteRange integrity is only structural. Approval requires an explicit
  // cryptographic CMS verification result from a trusted bank certificate chain.
  return signature?.passou === true &&
    /CMS verificado e cadeia de confiança bancária validada/i.test(signature.evidencia);
}

export function aggregateRisk(signals: SignalResult[], transactionAt: string | null, now = new Date()): AggregatedRisk {
  if (signals.some((signal) => signal.veto === true)) {
    return { status: "fraude", scoreAutenticidade: 5, risco: 95, signals };
  }

  const hasIntactSignature = hasVerifiedBankSignature(signals);
  const complements = signals.map((signal) => {
    const layoutFactor = hasIntactSignature && signal.categoria === "layout" ? 0.3 : 1;
    const contribution = Math.max(0, Math.min(1, signal.peso * signal.scoreRisco * layoutFactor));
    return 1 - contribution;
  });
  const riskUnit = 1 - complements.reduce((product, value) => product * value, 1);
  const rawRisk = riskUnit * 100;
  const risco = Math.round(rawRisk);
  const scoreAutenticidade = Math.max(0, Math.min(100, Math.round(100 - rawRisk)));

  if (rawRisk > 60) return { status: "fraude", scoreAutenticidade, risco, signals };
  if (rawRisk !== 0 || scoreAutenticidade !== 100) {
    return { status: "revisao_manual", scoreAutenticidade, risco, signals };
  }

  const requiredChecksPassed = REQUIRED_SIGNALS.every((id) =>
    signals.some((signal) => signal.id === id && signal.passou === true && signal.veto !== true)
  );
  if (!requiredChecksPassed || !hasVerifiedBankSignature(signals)) {
    return { status: "revisao_manual", scoreAutenticidade, risco, signals };
  }

  const transactionTime = transactionAt ? new Date(transactionAt).getTime() : Number.NaN;
  if (!Number.isFinite(transactionTime)) {
    return { status: "revisao_manual", scoreAutenticidade, risco, signals };
  }
  const ageMs = now.getTime() - transactionTime;
  if (ageMs < 0) return { status: "revisao_manual", scoreAutenticidade, risco, signals };
  if (ageMs > 48 * 60 * 60 * 1000) {
    return { status: "talao_antigo", scoreAutenticidade, risco, signals };
  }

  // Approval is independent of the end-of-day CSV. Reconciliation remains pending.
  return { status: "aprovado", scoreAutenticidade, risco, signals };
}
