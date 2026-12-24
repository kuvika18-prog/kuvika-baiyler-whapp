import test from "node:test";
import assert from "node:assert/strict";
import { shouldRouteToForensics, type DocumentFilterResult } from "./documentFilter.js";

function result(overrides: Partial<DocumentFilterResult> = {}): DocumentFilterResult {
  return {
    classification: "INCONCLUSIVE_DOCUMENT",
    reason: "Campos estruturais incompletos.",
    text: "BANCO BFA MULTICAIXA EXPRESS COMPROVATIVO PAGAMENTO KZ",
    keywordCount: 6,
    evidence: {
      bankAnchor: true,
      multicaixaAnchor: true,
      hasAngolaIban: false,
      hasAmount: false,
      hasDateTime: false,
      hasOperationReference: false,
      hasMulticaixaDestination: false,
      commercialDocumentMarker: false,
    },
    ...overrides,
  };
}

test("routes readable bank-anchored inconclusive PDFs to forensics", () => {
  assert.equal(shouldRouteToForensics(result()), true);
});

test("routes a structurally complete payment proof to forensics", () => {
  assert.equal(shouldRouteToForensics(result({ classification: "PAYMENT_PROOF" })), true);
});

test("does not route clearly non-financial documents", () => {
  assert.equal(shouldRouteToForensics(result({ classification: "NON_FINANCIAL_DOCUMENT" })), false);
});

test("does not route unreadable or image-only PDFs", () => {
  assert.equal(shouldRouteToForensics(result({ text: "BFA", keywordCount: 1 })), false);
});

test("does not route documents without bank/payment anchors", () => {
  assert.equal(shouldRouteToForensics(result({
    evidence: { ...result().evidence, bankAnchor: false, multicaixaAnchor: false },
  })), false);
});

test("does not route commercial documents even if they contain bank terms", () => {
  assert.equal(shouldRouteToForensics(result({
    evidence: { ...result().evidence, commercialDocumentMarker: true },
  })), false);
});

test("does not route inconclusive PDFs with fewer than three payment keywords", () => {
  assert.equal(shouldRouteToForensics(result({ keywordCount: 2 })), false);
});
