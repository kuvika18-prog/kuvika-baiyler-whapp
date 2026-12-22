import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { supabase } from "../config/supabase.js";
import type { AuditCertificate, AuditResult, ParsedAngolaReceipt, PdfMetadata } from "../types/receipt.js";
import {
  binarySignatureSignal, structureSignal, contentStreamSignal,
  businessInvariantsSignal, duplicateSignal, aggregateRisk,
} from "../forensics/index.js";
import type { AuditContext, SignalResult } from "../forensics/types.js";

function validDate(value: Date | undefined): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}

async function readMetadata(buffer: Buffer): Promise<PdfMetadata> {
  try {
    const pdf = await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false });
    return {
      producer: pdf.getProducer() || null,
      creator: pdf.getCreator() || null,
      author: pdf.getAuthor() || null,
      creationDate: validDate(pdf.getCreationDate()),
      modificationDate: validDate(pdf.getModificationDate()),
    };
  } catch {
    return { producer: null, creator: null, author: null, creationDate: null, modificationDate: null };
  }
}

function signalSummaries(signals: SignalResult[]): { findings: string[]; warnings: string[] } {
  return {
    findings: signals.filter((signal) => signal.passou).map((signal) => signal.evidencia),
    warnings: signals.filter((signal) => !signal.passou && !signal.veto && signal.peso > 0).map((signal) => signal.evidencia),
  };
}

export async function auditReceipt(
  buffer: Buffer,
  text: string,
  empresaId: string,
  parsed: ParsedAngolaReceipt,
): Promise<AuditResult> {
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const metadata = await readMetadata(buffer);
  const context: AuditContext = {
    buffer, text, empresaId, parsed, metadata, sha256, supabase,
    assinaturaIntegra: false,
  };

  // Ordered execution is intentional: the binary signal sets signatureIntegrity
  // before layout analysis so the aggregator can apply the documented 70% discount.
  const signals: SignalResult[] = [];
  for (const signal of [
    binarySignatureSignal, structureSignal, contentStreamSignal,
    businessInvariantsSignal, duplicateSignal,
  ]) {
    const result = await signal.run(context);
    signals.push(result);
    if (result.veto) break;
  }

  // If a veto short-circuits the chain, record the remaining signals as not run.
  const executed = new Set(signals.map((signal) => signal.id));
  for (const id of ["binary_signature", "pdf_structure", "pdf_content_stream",
    "angola_business_invariants", "global_duplicate"]) {
    if (!executed.has(id)) {
      signals.push({
        id, passou: false, peso: 0, scoreRisco: 0,
        evidencia: "Não executado porque um sinal anterior activou veto de segurança.",
      });
    }
  }

  const aggregate = aggregateRisk(signals, parsed.transactionAt);
  const { findings, warnings } = signalSummaries(signals);
  const certificate: AuditCertificate = {
    version: "2.0",
    score: aggregate.scoreAutenticidade,
    status: aggregate.status,
    checked_at: new Date().toISOString(),
    findings,
    warnings: aggregate.decisionReason ? [...warnings, aggregate.decisionReason] : warnings,
    signals: aggregate.signals,
    bank: parsed.bankName,
    extracted: {
      amount: parsed.amount,
      reference: parsed.reference,
      destination_iban: parsed.destinationIban,
      destination_phone: parsed.destinationPhone,
      beneficiary_name: parsed.beneficiaryName,
      originator_name: parsed.originatorName,
      originator_phone: parsed.originatorPhone,
      transaction_at: parsed.transactionAt,
    },
  };
  return {
    status: aggregate.status,
    score: aggregate.scoreAutenticidade,
    certificate,
    metadata,
    parsed,
    sha256,
  };
}
