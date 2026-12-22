import type { ParsedAngolaReceipt } from "../types/receipt.js";

const BANKS: Record<string, { code: string; name: string }> = {
  "0040": { code: "BAI", name: "Banco Angolano de Investimentos" },
  "0006": { code: "BFA", name: "Banco de Fomento Angola" },
  "0055": { code: "ATL", name: "Banco Millennium Atlântico" },
  "0051": { code: "BIC", name: "Banco BIC" },
  "0044": { code: "SOL", name: "Banco Sol" },
  "0047": { code: "OUTRO", name: "Banco Keve" },
  "0004": { code: "OUTRO", name: "BPC" },
  "0059": { code: "OUTRO", name: "Caixa Angola" },
  "0060": { code: "OUTRO", name: "Standard Bank Angola" },
  "0066": { code: "OUTRO", name: "Banco Yetu" },
  "0052": { code: "OUTRO", name: "BNI" },
  "0064": { code: "OUTRO", name: "Banco Prestígio" },
};

function bankCodeFromName(value: string | null): string | null {
  if (!value) return null;
  const text = value.toLocaleUpperCase("pt-AO").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (/\bBAI\b|BANCO ANGOLANO DE INVESTIMENTOS/.test(text)) return "BAI";
  if (/\bBFA\b|BANCO DE FOMENTO ANGOLA/.test(text)) return "BFA";
  if (/\bATL\b|MILLENNIUM ATLANTICO|BANCO ATLANTICO/.test(text)) return "ATL";
  if (/\bBIC\b|BANCO BIC/.test(text)) return "BIC";
  if (/\bSOL\b|BANCO SOL/.test(text)) return "SOL";
  if (/MULTICAIXA|\bMCX\b|EMIS/.test(text)) return "MCX";
  if (/BANCO KEVE|\bKEVE\b|\bBPC\b|CAIXA ANGOLA|STANDARD BANK|BANCO YETU|\bBNI\b|BANCO PRESTIGIO/.test(text)) return "OUTRO";
  return null;
}

export function normalizeIban(value: string): string {
  return value.replace(/[\s.-]/g, "").toUpperCase();
}

export function isValidIban(value: string): boolean {
  const iban = normalizeIban(value);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban) || iban.length < 15 || iban.length > 34) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const digits = /[A-Z]/.test(char) ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

export function normalizeAngolaPhone(value: string): string | null {
  let digits = value.replace(/\D/g, "");
  if (digits.startsWith("00244") && digits.length === 14) digits = digits.slice(2);
  if (digits.startsWith("244") && digits.length === 12) digits = digits.slice(3);
  return /^9\d{8}$/.test(digits) ? digits : null;
}

function firstMatch(text: string, patterns: RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

function parseAmount(value: string | null): number | null {
  if (!value) return null;
  const normalized = value.replace(/\s/g, "").replace(/\.(?=\d{3}(?:\D|$))/g, "").replace(",", ".");
  const amount = Number(normalized);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function parseAngolaDate(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.trim();
  const iso = normalized.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T]+(\d{2}:\d{2}(?::\d{2})?))?$/);
  const dmy = normalized.match(/^(\d{2})[/-](\d{2})[/-](\d{4})(?:[ T]+(\d{2}:\d{2}(?::\d{2})?))?$/);
  if (!iso && !dmy) return null;
  const year = Number(iso ? iso[1] : dmy![3]);
  const month = Number(iso ? iso[2] : dmy![2]);
  const day = Number(iso ? iso[3] : dmy![1]);
  const time = (iso ? iso[4] : dmy![4]) ?? "00:00:00";
  const [hour, minute, second = "00"] = time.split(":");
  const hours = Number(hour), minutes = Number(minute), seconds = Number(second);
  const localDate = new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds));
  if (localDate.getUTCFullYear() !== year || localDate.getUTCMonth() !== month - 1 ||
      localDate.getUTCDate() !== day || hours > 23 || minutes > 59 || seconds > 59) return null;
  return new Date(localDate.getTime() - 60 * 60 * 1000).toISOString();
}

export function parseAngolaBankReceipt(text: string): ParsedAngolaReceipt {
  const source = text.replace(/\u00a0/g, " ");
  const compact = source.replace(/\s+/g, " ");
  const upper = compact.toUpperCase();
  const isMulticaixaExpress = /MULTICAIXA|TRANSFER[EÊ]NCIA\s+EXPRESS|\bEMIS\b/i.test(upper);

  const rawIban = firstMatch(compact, [
    /\b(AO06(?:[.\s-]?\d){21})\b/i,
    /\bIBAN\s*[:\-]?\s*(AO\d{2}(?:[.\s-]?\d){21,27})/i,
    /\b(AO\d{2}(?:[.\s-]?\d){21,27})\b/i,
  ]);
  const destinationIban = rawIban ? normalizeIban(rawIban) : null;
  const bank = destinationIban ? BANKS[destinationIban.slice(4, 8)] : undefined;

  const sourceBankLabel = firstMatch(compact, [
    /(?:Banco\s+de\s+Origem|Banco\s+do\s+Ordenante|Banco\s+Remetente|Institui[cç][ãa]o\s+de\s+Origem)\s*[:\-]\s*([A-Za-zÀ-ÿ0-9 .-]{2,70})/i,
    /(?:Origem|Ordenante)\s*[-:]\s*(BAI|BFA|BIC|ATL|SOL|MCX|Multicaixa Express|Banco [A-Za-zÀ-ÿ ]{2,45})\b/i,
  ]);
  const headerLine = source.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
  const sourceBankCode = bankCodeFromName(sourceBankLabel) ?? bankCodeFromName(headerLine);
  const destinationBankLabel = firstMatch(compact, [
    /(?:Banco\s+de\s+Destino|Banco\s+Benefici[aá]rio|Institui[cç][ãa]o\s+de\s+Destino)\s*[:\-]\s*([A-Za-zÀ-ÿ0-9 .-]{2,70})/i,
  ]);
  const destinationBankCode = destinationIban && bank?.code
    ? bank.code
    : bankCodeFromName(destinationBankLabel) ?? (isMulticaixaExpress ? "MCX" : null);

  const rawAmount = firstMatch(compact, [
    /(?:Montante|Valor|Total)\s*[:\-]?\s*([\d. ]+(?:,[\d]{1,2})?)\s*(?:Kz|AKZ|AOA)?/i,
    /([\d. ]+,[\d]{2})\s*(?:Kz|AKZ|AOA)\b/i,
  ]);
  const amount = parseAmount(rawAmount);
  const reference = firstMatch(compact, [
    /(?:ID\s*(?:da\s*)?(?:Transa(?:ç|c)[ãa]o|Opera(?:ç|c)[ãa]o)|Transac[cç][aã]o|Transa[cç][aã]o|N(?:[úu]mero|[ºo.]?)?\s*(?:da\s*)?Opera(?:ç|c)[ãa]o|Refer[eê]ncia|C[oó]digo\s*(?:da\s*)?Opera(?:ç|c)[ãa]o)\s*[:#\-]?\s*([A-Z0-9-]{5,40})/i,
    /\b(?:TRX|TXN)[- ]?([A-Z0-9-]{6,32})\b/i,
  ]);

  const extractLabelledName = (labels: string[]): string | null => {
    for (const line of source.split(/\r?\n/)) {
      const label = labels.join("|");
      const match = line.match(new RegExp("^\\s*(?:" + label + ")\\s*[:\\-]\\s*(.{2,100}?)\\s*$", "i"));
      const value = match?.[1]?.trim().replace(/\s{2,}/g, " ");
      if (value && !/^(?:NIF|IBAN|AO\d|9\d{8}|Kz|AKZ|AOA)\b/i.test(value)) return value;
    }
    return null;
  };
  const beneficiaryName = extractLabelledName([
    "Nome\\s+do\\s+Benefici[aá]rio", "Destinat[aá]rio", "Benefici[aá]rio", "Titular", "Para",
  ]);
  const receiptPayerName = isMulticaixaExpress ? null : extractLabelledName([
    "Nome\\s+do\\s+Ordenante", "Ordenante", "Pagador", "Cliente", "Remetente", "De",
  ]);
  const originatorName = receiptPayerName;

  const destinationPhoneRaw = firstMatch(source, [
    /(?:N[ºo.]?\s*de\s*)?Telem[oó]vel\s+Destinat[aá]rio\s*[:\-]?\s*(\+?9[\d\s().-]{8,11})/i,
    /(?:Telefone|Telem[oó]vel|N[uú]mero\s+(?:de\s+)?(?:telefone|telem[oó]vel))\s+(?:do\s+)?Benefici[aá]rio\s*[:\-]?\s*(\+?\d[\d\s().-]{7,18})/i,
    /(?:Telefone|Telem[oó]vel|N[uú]mero\s+(?:de\s+)?(?:telefone|telem[oó]vel))\s+(?:de\s+)?Destino\s*[:\-]?\s*(\+?\d[\d\s().-]{7,18})/i,
    /(?:N[uú]mero\s+do\s+Benefici[aá]rio|N[ºo.]\s*Benefici[aá]rio)\s*[:\-]?\s*(\+?\d[\d\s().-]{7,18})/i,
    /Benefici[aá]rio\s*\(\s*(?:Telefone|Telem[oó]vel)\s*\)\s*[:\-]?\s*(\+?\d[\d\s().-]{7,18})/i,
    /Benefici[aá]rio\s*[:\-]?\s*[^\r\n]{0,55}?((?:\+244\s*)?9\d(?:[\s.-]?\d){7})/i,
  ]);
  const destinationPhone = destinationPhoneRaw ? normalizeAngolaPhone(destinationPhoneRaw) : null;
  const originatorPhoneRaw = firstMatch(source, [
    /(?:Telefone|Telem[oó]vel)\s+(?:do\s+)?(?:Ordenante|Pagador|Remetente)\s*[:\-]?\s*(\+?\d[\d\s().-]{7,18})/i,
    /(?:N[uú]mero\s+(?:do\s+)?(?:Pagador|Ordenante|Origem))\s*[:\-]?\s*(\+?\d[\d\s().-]{7,18})/i,
  ]);
  const originatorPhone = originatorPhoneRaw ? normalizeAngolaPhone(originatorPhoneRaw) : null;

  const dateValue = firstMatch(compact, [
    /(?:Data(?:\s*(?:\/|e)\s*Hora|\s+(?:(?:da|de|do)\s+)?(?:Opera(?:ç|c)[ãa]o|Transa(?:ç|c)[ãa]o|Transfer[eê]ncia|Movimento))?)\s*[:\-]?\s*((?:\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{2}[/-]\d{4})(?:[ T]+\d{2}:\d{2}(?::\d{2})?)?)/i,
  ]);
  const transactionAt = parseAngolaDate(dateValue);
  const paymentMethod = isMulticaixaExpress ? "multicaixa_express"
    : /DEP[ÓO]SITO/i.test(upper) ? "deposito"
      : /TRANSFER[EÊ]NCIA|TRANSFER/i.test(upper) ? "transferencia" : "outro";

  return {
    bankCode: destinationBankCode ?? "OUTRO",
    bankName: destinationIban && bank ? bank.name
      : destinationBankLabel ?? (isMulticaixaExpress ? (destinationPhone ? "Multicaixa Express (Telemóvel)" : "Multicaixa Express")
        : bank?.name ?? "Banco não identificado"),
    sourceBankCode, destinationBankCode, amount, reference, destinationIban, destinationPhone,
    beneficiaryName, receiptPayerName, originatorName, originatorPhone, transactionAt, paymentMethod,
  };
}
