import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { supabase } from "../config/supabase.js";
import { isValidIban } from "./angolaBankParser.js";
import type { AuditCertificate, AuditResult, ParsedAngolaReceipt, PdfMetadata } from "../types/receipt.js";

const EDITORS = ["Canva","Photoshop","CorelDRAW","GIMP","Figma","PicsArt","Pixellab","Snapseed","InShot","iLovePDF","Smallpdf","Sejda","PDFescape","Foxit","PDFelement","Nitro","WPS","CamScanner","Acrobat Pro","ReportLab","FPDF","PyPDF","PyMuPDF","fitz","PDFKit","Puppeteer","wkhtmltopdf","WeasyPrint","TCPDF","DOMPDF","Microsoft Word","Microsoft Excel","LibreOffice","Google Docs","Apple Pages"];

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

export async function auditReceipt(buffer: Buffer, text: string, empresaId: string, parsed: ParsedAngolaReceipt): Promise<AuditResult> {
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const metadata = await readMetadata(buffer);
  const findings: string[] = [];
  const warnings: string[] = [];
  let score = 100;
  let status: AuditResult["status"] = "aprovado";
  const fraud = (message: string, penalty = 45) => { findings.push(message); score -= penalty; status = "fraude"; };
  const suspect = (message: string, penalty = 15) => { warnings.push(message); score -= penalty; if (status !== "fraude") status = "suspeito"; };

  if (/\b(AGENDADO|PENDENTE DE AUTORIZA(?:Ç|C)[ÃA]O|RASCUNHO|SIMULA(?:Ç|C)[ÃA]O)\b/i.test(text)) fraud("O documento indica uma operação não concluída.", 60);
  if (text.trim().length < 20) fraud("Documento sem camada de texto nativa.", 60);

  const metadataText = [metadata.producer, metadata.creator, metadata.author].filter(Boolean).join(" ").toLowerCase();
  if (EDITORS.some((editor) => metadataText.includes(editor.toLowerCase()))) suspect("Foi identificada uma ferramenta de edição ou geração nos metadados.", 25);
  const eofCount = buffer.toString("latin1").match(/%%EOF/g)?.length ?? 0;
  if (eofCount > 1) suspect("A estrutura do PDF contém múltiplos marcadores de encerramento.", 20);
  if (metadata.creationDate && metadata.modificationDate && metadata.modificationDate.getTime() - metadata.creationDate.getTime() > 60_000) suspect("A data de modificação é posterior à data de criação.", 25);
  if (!metadata.producer?.trim() && !metadata.creator?.trim()) suspect("Os metadados de emissão não estão disponíveis; confirmar diretamente no banco.", 15);

  if (parsed.destinationIban) {
    if (!isValidIban(parsed.destinationIban)) fraud("O IBAN de destino não passou a validação de integridade.", 50);
    else {
      const { data, error } = await supabase.from("bank_accounts").select("iban").eq("company_id", empresaId).eq("is_active", true);
      if (error) throw new Error(`Falha ao consultar contas bancárias da empresa: ${error.message}`);
      const accounts = (data ?? []).map((row) => String(row.iban).replace(/[\s.-]/g, "").toUpperCase());
      if (!accounts.length) suspect("A empresa ainda não tem uma conta ativa configurada para conferência.", 15);
      else if (!accounts.includes(parsed.destinationIban)) fraud("O IBAN beneficiário não corresponde às contas ativas da empresa.", 55);
      else findings.push("IBAN beneficiário conferido com a conta empresarial.");
    }
  } else suspect("Não foi possível extrair o IBAN beneficiário.", 15);

  const { data: hashMatches, error: hashError } = await supabase.from("receipts").select("id").eq("company_id", empresaId).eq("file_sha256", sha256).limit(1);
  if (hashError) throw new Error(`Falha na verificação de duplicidade SHA-256: ${hashError.message}`);
  if (hashMatches?.length) fraud("O ficheiro já consta no histórico de comprovativos.", 60);

  if (parsed.reference) {
    const { data: referenceMatches, error: referenceError } = await supabase.from("receipts").select("id").eq("company_id", empresaId).eq("reference", parsed.reference).limit(1);
    if (referenceError) throw new Error(`Falha na verificação da referência da operação: ${referenceError.message}`);
    if (referenceMatches?.length) fraud("A referência da operação já consta no histórico.", 60);
    else findings.push("Referência da operação não encontrada no histórico.");
  } else suspect("Não foi possível extrair uma referência bancária.", 10);
  if (parsed.amount !== null) findings.push("Montante extraído do documento.");
  else suspect("O montante não pôde ser extraído automaticamente.", 10);
  if (parsed.bankName !== "Banco não identificado") findings.push("Instituição bancária identificada.");

  score = Math.max(0, Math.min(100, Math.round(score)));
  if (status === "aprovado" && score < 75) status = "suspeito";
  const certificate: AuditCertificate = {
    version: "1.0", score, status, checked_at: new Date().toISOString(), findings, warnings, bank: parsed.bankName,
    extracted: { amount: parsed.amount, reference: parsed.reference, destination_iban: parsed.destinationIban, originator_name: parsed.originatorName, originator_phone: parsed.originatorPhone, transaction_at: parsed.transactionAt },
  };
  return { status, score, certificate, metadata, parsed, sha256 };
}
