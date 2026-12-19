import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { supabase } from "../config/supabase.js";
import { isValidIban, normalizeAngolaPhone } from "./angolaBankParser.js";
import type { AuditCertificate, AuditResult, ParsedAngolaReceipt, PdfMetadata } from "../types/receipt.js";

const EDITORS = [
  "Canva", "Photoshop", "CorelDRAW", "GIMP", "Figma", "PicsArt", "Pixellab", "Snapseed",
  "InShot", "iLovePDF", "Smallpdf", "Sejda", "PDFescape", "Foxit", "PDFelement", "Nitro",
  "WPS", "CamScanner", "Acrobat Pro", "ReportLab", "FPDF", "PyPDF", "PyMuPDF", "fitz",
  "PDFKit", "Puppeteer", "wkhtmltopdf", "WeasyPrint", "TCPDF", "DOMPDF", "Microsoft Word",
  "Microsoft Excel", "LibreOffice", "Google Docs", "Apple Pages",
];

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

export async function auditReceipt(
  buffer: Buffer,
  text: string,
  empresaId: string,
  parsed: ParsedAngolaReceipt,
): Promise<AuditResult> {
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const metadata = await readMetadata(buffer);
  const findings: string[] = [];
  const warnings: string[] = [];
  let score = 100;
  let status: AuditResult["status"] = "aprovado";
  const fraud = (message: string, penalty = 45) => { findings.push(message); score -= penalty; status = "fraude"; };
  const suspect = (message: string, penalty = 15) => {
    warnings.push(message);
    score -= penalty;
    if (status !== "fraude") status = "suspeito";
  };

  if (/\b(AGENDADO|PENDENTE DE AUTORIZA(?:Ç|C)[ÃA]O|RASCUNHO|SIMULA(?:Ç|C)[ÃA]O)\b/i.test(text)) {
    fraud("O documento indica uma operação não concluída.", 60);
  }
  if (text.trim().length < 20) fraud("Documento sem camada de texto nativa (possível imagem colada).", 60);

  const metadataText = [metadata.producer, metadata.creator, metadata.author].filter(Boolean).join(" ").toLowerCase();
  // EMIS and banks can legitimately produce iText PDFs. Do not treat iText
  // itself as an editor: only the explicit external-editor signatures below
  // are blocked. Keep this predicate for audit visibility and future metadata rules.
  const hasITextProducer = /\bitext\b/i.test(metadataText);
  const hasBankSignatureMarker = /digitally\s+signed\s+by/i.test(text);
  const hasOfficialBankMarker = /\b(?:EMIS|BAI|BFA)\b/i.test(text);
  const timestampsMatch = Boolean(
    metadata.creationDate && metadata.modificationDate &&
    metadata.creationDate.getTime() === metadata.modificationDate.getTime()
  );
  const trustedITextProfile = hasITextProducer && timestampsMatch &&
    (hasBankSignatureMarker || hasOfficialBankMarker);
  const matchedEditor = EDITORS.find((editor) => metadataText.includes(editor.toLowerCase()));
  if (matchedEditor && !(trustedITextProfile && /itext/i.test(matchedEditor))) {
    fraud(`Metadados identificam ferramenta de edição/geração: ${matchedEditor}.`, 60);
  }

  const eofCount = buffer.toString("latin1").match(/%%EOF/g)?.length ?? 0;
  if (eofCount !== 1) fraud(`O PDF deve conter exactamente um marcador %%EOF (encontrados: ${eofCount}).`, 45);

  if (metadata.creationDate && metadata.modificationDate &&
      metadata.modificationDate.getTime() - metadata.creationDate.getTime() > 60_000) {
    suspect("A data de modificação é posterior à data de criação.", 25);
  }
  if (!metadata.producer?.trim() && !metadata.creator?.trim() && !metadata.author?.trim()) {
    suspect("Metadados de emissão removidos ou indisponíveis; confirmação manual obrigatória.", 25);
  }

  if (parsed.paymentMethod === "multicaixa_express") {
    const beneficiaryPhone = parsed.destinationPhone ? normalizeAngolaPhone(parsed.destinationPhone) : null;
    const { data, error } = await supabase.from("bank_accounts")
      .select("phone_number")
      .eq("company_id", empresaId)
      .eq("account_type", "multicaixa_phone")
      .eq("is_active", true);
    if (error) throw new Error(`Falha ao consultar números Multicaixa Express da empresa: ${error.message}`);
    const authorizedPhones = (data ?? [])
      .map((row) => normalizeAngolaPhone(String(row.phone_number ?? "")))
      .filter((phone): phone is string => phone !== null);
    if (authorizedPhones.length === 0) {
      // No configured account is missing configuration, not evidence of fraud.
      warnings.push("Conta destino não configurada no painel");
    } else if (!beneficiaryPhone) {
      fraud("Não foi possível extrair um telefone beneficiário Multicaixa Express válido.", 60);
    } else if (!authorizedPhones.includes(beneficiaryPhone)) {
      fraud("Número de telefone beneficiário não corresponde à conta da empresa.", 70);
    } else {
      findings.push("Telefone beneficiário Multicaixa Express confirmado nas contas activas da empresa.");
    }
  } else if (parsed.destinationIban) {
    const { data, error } = await supabase.from("bank_accounts")
      .select("iban")
      .eq("company_id", empresaId)
      .eq("account_type", "iban")
      .eq("is_active", true);
    if (error) throw new Error(`Falha ao consultar contas bancárias da empresa: ${error.message}`);
    const accounts = (data ?? []).map((row) => String(row.iban ?? "").replace(/[\\s.-]/g, "").toUpperCase()).filter(Boolean);
    if (accounts.length === 0) {
      warnings.push("Conta destino não configurada no painel");
    } else if (!isValidIban(parsed.destinationIban)) {
      fraud("O IBAN de destino não passou a validação de integridade.", 50);
    } else if (!accounts.includes(parsed.destinationIban)) {
      fraud("O IBAN beneficiário não corresponde às contas activas da empresa.", 55);
    } else {
      findings.push("IBAN beneficiário conferido com a conta empresarial.");
    }
  } else {
      const { data, error } = await supabase.from("bank_accounts")
        .select("iban")
        .eq("company_id", empresaId)
        .eq("account_type", "iban")
        .eq("is_active", true);
      if (error) throw new Error(`Falha ao consultar contas bancárias da empresa: ${error.message}`);
      const accounts = (data ?? []).map((row) => String(row.iban ?? "").replace(/[\s.-]/g, "").toUpperCase()).filter(Boolean);
      if (accounts.length === 0) {
        warnings.push("Conta destino não configurada no painel");
      } else if (!accounts.includes(parsed.destinationIban)) {
        fraud("O IBAN beneficiário não corresponde às contas activas da empresa.", 55);
      } else {
        findings.push("IBAN beneficiário conferido com a conta empresarial.");
      }
    }
  } else {
    // Missing company configuration must not lower authenticity. Missing or
    // malformed destination data is still surfaced for manual review.
    warnings.push("Conta destino não configurada no painel");
  }

  // Global fingerprints detect reuse across all companies without returning another
  // tenant's data; the backend only receives a boolean-like existence result.
  const { data: hashMatches, error: hashError } = await supabase.from("receipts")
    .select("id")
    .eq("file_sha256", sha256)
    .limit(1);
  if (hashError) throw new Error(`Falha na verificação global de duplicidade SHA-256: ${hashError.message}`);
  if (hashMatches?.length) fraud("O ficheiro (SHA-256) já consta no histórico global de comprovativos.", 70);

  if (parsed.reference) {
    const { data: referenceMatches, error: referenceError } = await supabase.from("receipts")
      .select("id")
      .eq("reference", parsed.reference)
      .limit(1);
    if (referenceError) throw new Error(`Falha na verificação global do número de operação: ${referenceError.message}`);
    if (referenceMatches?.length) fraud("O número de operação já consta no histórico global de comprovativos.", 70);
    else findings.push("Número de operação não encontrado no histórico global.");
  } else {
    suspect("Não foi possível extrair o ID da transacção/operação.", 15);
  }

  if (parsed.amount !== null) findings.push("Montante extraído do documento.");
  else suspect("O montante não pôde ser extraído automaticamente.", 10);
  if (parsed.bankName !== "Banco não identificado") findings.push("Instituição/canal de pagamento identificado.");

  score = Math.max(0, Math.min(100, Math.round(score)));
  if (status === "aprovado" && score < 75) status = "suspeito";

  const certificate: AuditCertificate = {
    version: "1.1",
    score,
    status,
    checked_at: new Date().toISOString(),
    findings,
    warnings,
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
  return { status, score, certificate, metadata, parsed, sha256 };
}
