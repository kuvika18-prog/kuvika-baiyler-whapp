import test from "node:test";
import assert from "node:assert/strict";
import { normalizeAngolaPhone, parseAngolaBankReceipt } from "./angolaBankParser.js";
import { classifyDocument } from "../filters/documentFilter.js";

test("parses Multicaixa Express phone beneficiary without IBAN", () => {
  const parsed = parseAngolaBankReceipt([
    "EMIS - MULTICAIXA EXPRESS",
    "Ordenante: CLIENTE DE TESTE",
    "Beneficiário: LOJA EXEMPLO",
    "Telefone Beneficiário: +244 923 456 789",
    "Montante: 3.000,00 Kz",
    "ID da Transação: ABC1234567",
    "Data/Hora: 19/12/2026 14:30",
  ].join("\n"));

  assert.equal(parsed.paymentMethod, "multicaixa_express");
  assert.equal(parsed.bankCode, "MCX");
  assert.equal(parsed.bankName, "Multicaixa Express (Telemóvel)");
  assert.equal(parsed.originatorName, null);
  assert.equal(parsed.beneficiaryName, "LOJA EXEMPLO");
  assert.equal(parsed.destinationPhone, "923456789");
  assert.equal(parsed.destinationIban, null);
  assert.equal(parsed.amount, 3000);
  assert.equal(parsed.reference, "ABC1234567");
  assert.equal(parsed.transactionAt, "2026-12-19T13:30:00.000Z");
});

test("normalizes local and +244 beneficiary phone formats", () => {
  assert.equal(normalizeAngolaPhone("923 456 789"), "923456789");
  assert.equal(normalizeAngolaPhone("+244 923 456 789"), "923456789");
  assert.equal(normalizeAngolaPhone("244923456789"), "923456789");
  assert.equal(normalizeAngolaPhone("123456789"), null);
});

test("does not infer a destination phone from an unlabelled number", () => {
  const parsed = parseAngolaBankReceipt([
    "MULTICAIXA EXPRESS",
    "Ordenante: CLIENTE DE TESTE",
    "923456789",
    "Montante: 3.000,00 Kz",
  ].join("\n"));

  assert.equal(parsed.destinationPhone, null);
});

test("does not mistake the payer phone for the beneficiary phone", () => {
  const parsed = parseAngolaBankReceipt([
    "MULTICAIXA EXPRESS",
    "Ordenante: CLIENTE DE TESTE",
    "Telefone do Ordenante: +244 931 222 333",
    "Beneficiário: LOJA EXEMPLO",
    "Telemóvel Beneficiário: 923456789",
  ].join("\n"));

  assert.equal(parsed.originatorPhone, "931222333");
  assert.equal(parsed.destinationPhone, "923456789");
});

test("keeps the existing payer phone extraction for explicitly labelled payer fields", () => {
  const parsed = parseAngolaBankReceipt([
    "Transferência",
    "Ordenante: CLIENTE DE TESTE",
    "Telefone do Ordenante: +244 923 456 789",
    "Montante: 3.000,00 Kz",
  ].join("\n"));

  assert.equal(parsed.originatorPhone, "923456789");
});

test("extracts beneficiary phone when EMIS labels it as number of mobile phone or inline", () => {
  const parsed = parseAngolaBankReceipt([
    "EMIS - TRANSFERÊNCIA EXPRESS",
    "Ordenante: CLIENTE DE TESTE",
    "Beneficiário: LOJA EXEMPLO",
    "Número de Telemóvel do Beneficiário: +244 923 456 789",
    "Montante: 3.000,00 Kz",
    "ID da Operação: OP12345678",
  ].join("\n"));

  assert.equal(parsed.paymentMethod, "multicaixa_express");
  assert.equal(parsed.destinationPhone, "923456789");
  assert.equal(parsed.reference, "OP12345678");

  const inline = parseAngolaBankReceipt([
    "MULTICAIXA EXPRESS",
    "Beneficiário (Telefone): 923 456 789",
  ].join("\n"));
  assert.equal(inline.destinationPhone, "923456789");
});


test("parses dotted BAI IBAN and EMIS Transacção reference", () => {
  const parsed = parseAngolaBankReceipt([
    "BAI - MULTICAIXA",
    "IBAN: AO06.0040.0000.2445.7397.1019.8",
    "Transacção 23574585",
    "Montante: 12.500,00 Kz",
  ].join("\n"));

  assert.equal(parsed.destinationIban, "AO06004000002445739710198");
  assert.equal(parsed.reference, "23574585");
});

test("parses BFA recipient mobile number and labels the channel", () => {
  const parsed = parseAngolaBankReceipt([
    "BFA - MULTICAIXA EXPRESS",
    "Destinatário: JOSE CHAMUENE CAPAMBA",
    "Nº de Telemóvel Destinatário 938 147 993",
    "Transacção 26788642",
    "Montante: 1.500,00 Kz",
  ].join("\n"));

  assert.equal(parsed.destinationPhone, "938147993");
  assert.equal(parsed.beneficiaryName, "JOSE CHAMUENE CAPAMBA");
  assert.equal(parsed.bankName, "Multicaixa Express (Telemóvel)");
  assert.equal(parsed.reference, "26788642");
});

test("parses ISO transaction date and applies Angola UTC+01 offset", () => {
  const parsed = parseAngolaBankReceipt([
    "BAI - MULTICAIXA EXPRESS",
    "Data/Hora: 2026-11-19 15:28:40",
    "Montante: 5.000,00 Kz",
  ].join("\n"));
  assert.equal(parsed.transactionAt, "2026-11-19T14:28:40.000Z");
});

test("parses ISO date with seconds in BFA receipt", () => {
  const parsed = parseAngolaBankReceipt([
    "BFA - MULTICAIXA EXPRESS",
    "Data da Operação: 2026-11-27 13:51:27",
  ].join("\n"));
  assert.equal(parsed.transactionAt, "2026-11-27T12:51:27.000Z");
});

test("parses day-first date with seconds and Angola UTC+01 offset", () => {
  const parsed = parseAngolaBankReceipt([
    "MULTICAIXA EXPRESS",
    "Data/Hora: 19/11/2026 15:28:40",
  ].join("\n"));
  assert.equal(parsed.transactionAt, "2026-11-19T14:28:40.000Z");
});

test("rejects impossible transaction dates", () => {
  const parsed = parseAngolaBankReceipt([
    "MULTICAIXA EXPRESS",
    "Data/Hora: 2026-02-30 15:28:40",
  ].join("\n"));
  assert.equal(parsed.transactionAt, null);
});

test("parses common BAI/BFA transaction date label variants", () => {
  for (const label of ["Data da Transação", "Data de Operação", "Data da Transferência", "Data do Movimento"]) {
    const parsed = parseAngolaBankReceipt([
      "BAI - TRANSFERÊNCIA",
      label + ": 19/12/2026 14:30",
      "Montante: 5.000,00 Kz",
    ].join("\\n"));
    assert.equal(parsed.transactionAt, "2026-12-19T13:30:00.000Z", label);
  }
});


test("separates PDF beneficiary, PDF payer and WhatsApp sender semantics", () => {
  const b2b = parseAngolaBankReceipt([
    "BFA - TRANSFERÊNCIA",
    "Ordenante: EMPRESA ALFA LDA",
    "Destinatário: EMPRESA BETA LDA",
    "Montante: 125.000,00 Kz",
    "Referência: BFA1234567",
  ].join("\n"));
  assert.equal(b2b.receiptPayerName, "EMPRESA ALFA LDA");
  assert.equal(b2b.originatorName, "EMPRESA ALFA LDA");
  assert.equal(b2b.beneficiaryName, "EMPRESA BETA LDA");

  const mcx = parseAngolaBankReceipt([
    "MULTICAIXA EXPRESS",
    "Destinatário: HIGINO ANTONIO MATEUS",
    "Montante: 5.000,00 Kz",
  ].join("\n"));
  assert.equal(mcx.beneficiaryName, "HIGINO ANTONIO MATEUS");
  assert.equal(mcx.receiptPayerName, null);
});

test("identifies origin and destination banks only from explicit PDF fields", () => {
  const parsed = parseAngolaBankReceipt([
    "Transferência interbancária",
    "Banco de Origem: BAI",
    "IBAN Destino: AO0600060000000000000000000",
    "Ordenante: CLIENTE TESTE",
    "Montante: 3.000,00 Kz",
  ].join("\n"));
  assert.equal(parsed.sourceBankCode, "BAI");
  assert.equal(parsed.destinationBankCode, "BFA");
  assert.equal(parsed.bankCode, "BFA");

  const unknown = parseAngolaBankReceipt([
    "Transferência bancária",
    "Ordenante: CLIENTE TESTE",
    "Montante: 3.000,00 Kz",
  ].join("\n"));
  assert.equal(unknown.sourceBankCode, null);
  assert.equal(unknown.destinationBankCode, null);
});


test("classifies a structured BAI bank transfer as PAYMENT_PROOF", () => {
  const result = classifyDocument([
    "BAI - COMPROVATIVO DE TRANSFERENCIA",
    "IBAN Destino: AO0600400000000000000000000",
    "Montante: 12.500,00 Kz",
    "Data/Hora: 19/12/2026 14:30",
    "Nº de Operação: BAI12345678",
  ].join("\\n"), { isPdf: true, pageCount: 1, fileSizeBytes: 12000 });
  assert.equal(result.classification, "PAYMENT_PROOF");
});

test("classifies a structured Multicaixa Express transfer using destination mobile as evidence", () => {
  const result = classifyDocument([
    "EMIS - MULTICAIXA EXPRESS",
    "Beneficiário: LOJA EXEMPLO",
    "Telefone Beneficiário: +244 923 456 789",
    "Montante: 3.000,00 Kz",
    "Data/Hora: 19/12/2026 14:30",
    "ID da Transação: ABC1234567",
  ].join("\\n"), { isPdf: true, pageCount: 1, fileSizeBytes: 9000 });
  assert.equal(result.classification, "PAYMENT_PROOF");
});

test("classifies proforma and contract documents as NON_FINANCIAL_DOCUMENT", () => {
  for (const phrase of ["Fatura Proforma", "Contrato", "Orçamento", "Catálogo"]) {
    const result = classifyDocument(phrase + "\\nFornecedor: Empresa de Teste\\nValor: 50.000 Kz", {
      isPdf: true, pageCount: 1, fileSizeBytes: 5000,
    });
    assert.equal(result.classification, "NON_FINANCIAL_DOCUMENT", phrase);
  }
});

test("classifies ambiguous bank mentions as INCONCLUSIVE_DOCUMENT", () => {
  const result = classifyDocument("BAI\\nDocumento de informação\\nValor: 12.000 Kz", {
    isPdf: true, pageCount: 1, fileSizeBytes: 5000,
  });
  assert.equal(result.classification, "INCONCLUSIVE_DOCUMENT");
});

test("classifies image-only, encrypted and corrupted PDFs as INCONCLUSIVE_DOCUMENT", () => {
  assert.equal(classifyDocument("", { isPdf: true, pageCount: 1, fileSizeBytes: 5000 }).classification, "INCONCLUSIVE_DOCUMENT");
  assert.equal(classifyDocument("", { isPdf: true, encrypted: true, extractionError: "password required" }).classification, "INCONCLUSIVE_DOCUMENT");
  assert.equal(classifyDocument("", { isPdf: true, corrupted: true, extractionError: "invalid xref" }).classification, "INCONCLUSIVE_DOCUMENT");
});
