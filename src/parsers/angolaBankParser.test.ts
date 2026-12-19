import test from "node:test";
import assert from "node:assert/strict";
import { parseAngolaBankReceipt } from "./angolaBankParser.js";

test("identifies Multicaixa Express and extracts an explicitly labelled payer phone", () => {
  const parsed = parseAngolaBankReceipt([
    "MULTICAIXA EXPRESS",
    "Ordenante: CLIENTE DE TESTE",
    "Telemóvel: +244 923 456 789",
    "Montante: 3.000,00 Kz",
    "Referência: ABC1234567",
    "Data: 19/12/2026 14:30",
  ].join("\n"));

  assert.equal(parsed.paymentMethod, "multicaixa_express");
  assert.equal(parsed.originatorPhone, "+244923456789");
  assert.equal(parsed.originatorName, "CLIENTE DE TESTE");
  assert.equal(parsed.amount, 3000);
});

test("does not infer payer phone from an unlabelled numeric value", () => {
  const parsed = parseAngolaBankReceipt([
    "MULTICAIXA EXPRESS",
    "Ordenante: CLIENTE DE TESTE",
    "923456789",
    "Montante: 3.000,00 Kz",
  ].join("\n"));

  assert.equal(parsed.originatorPhone, null);
});
