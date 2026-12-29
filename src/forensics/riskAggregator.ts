import type { AuditStatus } from "../types/receipt.js";
import type { SignalResult } from "./types.js";

export interface AggregatedRisk {
  status: AuditStatus;
  scoreAutenticidade: number;
  risco: number;
  signals: SignalResult[];
  decisionReason?: string;
}

const REQUIRED_SIGNALS = [
  "binary_signature",
  "pdf_structure",
  "pdf_content_stream",
  "angola_business_invariants",
  "global_duplicate",
] as const;

function hasStructurallyValidByteRange(signals: SignalResult[]): boolean {
  const signature = signals.find((signal) => signal.id === "binary_signature");
  return signature?.passou === true &&
    /ByteRange estruturalmente íntegro/i.test(signature.evidencia);
}

export function aggregateRisk(signals: SignalResult[], _transactionAt: string | null, _now = new Date()): AggregatedRisk {
  // Exactly 48 hours is eligible; future timestamps and older receipts are rejected immediately.
  if (_transactionAt) {
    const transactionTime = new Date(_transactionAt).getTime();
    const nowTime = _now.getTime();
    if (!Number.isFinite(transactionTime) || transactionTime > nowTime || nowTime - transactionTime > 48 * 60 * 60 * 1000) {
      return { status: "rejeitado", scoreAutenticidade: 0, risco: 100, signals, decisionReason: "Comprovativo emitido há mais de 48 horas" };
    }
  }

  if (signals.some((signal) => signal.veto === true)) {
    return { status: "fraude", scoreAutenticidade: 5, risco: 95, signals };
  }

  const hasIntactSignature = hasStructurallyValidByteRange(signals);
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

  const signature = signals.find((signal) => signal.id === "binary_signature");
  const hasVerifiedBankSignature = signature?.passou === true &&
    /CMS verificado e cadeia de confiança bancária validada/i.test(signature.evidencia);
  if (signature && !hasVerifiedBankSignature) {
    return { status: "revisao_manual", scoreAutenticidade, risco, signals };
  }
  if (scoreAutenticidade !== 100) {
    return { status: "rejeitado", scoreAutenticidade, risco, signals };
  }

  const requiredChecksPassed = REQUIRED_SIGNALS.every((id) =>
    signals.some((signal) => signal.id === id && signal.passou === true && signal.veto !== true)
  );
  if (!requiredChecksPassed || !hasStructurallyValidByteRange(signals)) {
    return { status: "rejeitado", scoreAutenticidade, risco, signals };
  }

  // CSV/bank reconciliation remains separate from this document decision.
  return { status: "aprovado", scoreAutenticidade, risco, signals };
}
