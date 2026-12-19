import pdfParse from "pdf-parse";
export const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;
const BANK_KEYWORDS = ["IBAN","AO06","MONTANTE","KZ","AKZ","OPERAÇÃO","OPERACAO","TRANSAÇÃO","TRANSACAO","EMIS","MULTICAIXA","BAI","BFA","ATLÂNTICO","ATLANTICO","BIC","SOL","KEVE","BPC","COMPROVATIVO","TRANSFERÊNCIA","TRANSFERENCIA"] as const;
export interface DocumentFilterResult { accepted: boolean; reason: string; text?: string; keywordCount: number; }
export async function filterBankPdf(buffer: Buffer): Promise<DocumentFilterResult> {
 if (!buffer.length) return {accepted:false,reason:"Ficheiro vazio.",keywordCount:0};
 if (buffer.length > MAX_RECEIPT_BYTES) return {accepted:false,reason:"Documento acima do limite de 3 MB.",keywordCount:0};
 if (buffer.subarray(0,5).toString("ascii") !== "%PDF-") return {accepted:false,reason:"Assinatura PDF inválida.",keywordCount:0};
 const parsed = await pdfParse(buffer);
 const text = (parsed.text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toUpperCase();
 const keywordCount = BANK_KEYWORDS.reduce((count,keyword)=>count+(text.includes(keyword.normalize("NFD").replace(/[\u0300-\u036f]/g,""))?1:0),0);
 if (keywordCount < 3) return {accepted:false,reason:"Conteúdo bancário insuficiente.",keywordCount};
 return {accepted:true,reason:"Documento com conteúdo bancário identificado.",text:parsed.text ?? "",keywordCount};
}