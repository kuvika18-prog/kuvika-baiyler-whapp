import test from "node:test";
import assert from "node:assert/strict";
import { normalizeAngolaPhone, parseAngolaBankReceipt } from "./angolaBankParser.js";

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
  assert.equal(parsed.bankName, "Multicaixa Express");
  assert.equal(parsed.originatorName, "CLIENTE DE TESTE");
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
