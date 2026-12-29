import test from "node:test";
import assert from "node:assert/strict";
import { aggregateRisk } from "./riskAggregator.js";
import { binarySignatureSignal } from "./binarySignatureSignal.js";
import type { AuditContext, SignalResult } from "./types.js";

const now = new Date("2026-12-19T12:00:00.000Z");
const signal = (id: string, peso: number, scoreRisco: number, extra: Partial<SignalResult> = {}): SignalResult => ({
  id, passou: scoreRisco === 0, peso, scoreRisco, evidencia: "test", ...extra,
});
const complete = (): SignalResult[] => [
  signal("binary_signature", 1, 0.01, { passou: false, evidencia: "ByteRange estruturalmente íntegro; CMS e cadeia de confiança bancária ainda não foram verificados criptograficamente." }),
  signal("pdf_structure", 0.8, 0),
  signal("pdf_content_stream", 0.45, 0),
  signal("angola_business_invariants", 0.9, 0),
  signal("global_duplicate", 0.95, 0),
];

test("veto always returns fraud with authenticity score 5", () => {
  const result = aggregateRisk([{ ...signal("layout", 1, 1), veto: true }], now.toISOString(), now);
  assert.equal(result.status, "fraude");
  assert.equal(result.scoreAutenticidade, 5);
});

test("an unverified bank signature is penalized and stays in manual review", () => {
  const result = aggregateRisk(complete(), now.toISOString(), now);
  assert.equal(result.scoreAutenticidade, 99);
  assert.equal(result.status, "revisao_manual");
});

test("a perfect score with trusted CMS signature is approved", () => {
  const signals = complete().map((item) => item.id === "binary_signature"
    ? { ...item, passou: true, peso: 0, scoreRisco: 0, evidencia: "ByteRange estruturalmente íntegro; CMS verificado e cadeia de confiança bancária validada." }
    : item);
  const result = aggregateRisk(signals, now.toISOString(), now);
  assert.equal(result.scoreAutenticidade, 100);
  assert.equal(result.status, "aprovado");
});

test("a score below 100 with a verified signature never auto-approves", () => {
  const signals = complete().map((item) => {
    if (item.id === "binary_signature") {
      return { ...item, passou: true, peso: 0, scoreRisco: 0, evidencia: "ByteRange estruturalmente íntegro; CMS verificado e cadeia de confiança bancária validada." };
    }
    if (item.id === "pdf_structure") return { ...item, passou: false, peso: 0.1, scoreRisco: 0.1 };
    return item;
  });
  const result = aggregateRisk(signals, now.toISOString(), now);
  assert.equal(result.status, "rejeitado");
});

test("missing required signals are rejected automatically", () => {
  const result = aggregateRisk([], now.toISOString(), now);
  assert.equal(result.status, "rejeitado");
  assert.equal(result.scoreAutenticidade, 100);
});

test("a receipt older than 48 hours is rejected immediately", () => {
  const old = new Date(now.getTime() - 48 * 60 * 60 * 1000 - 1).toISOString();
  const result = aggregateRisk(complete(), old, now);
  assert.equal(result.status, "rejeitado");
  assert.equal(result.decisionReason, "Comprovativo emitido há mais de 48 horas");
});

test("a receipt exactly 48 hours old remains time-eligible but requires signature review", () => {
  const boundary = new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString();
  const result = aggregateRisk(complete(), boundary, now);
  assert.equal(result.status, "revisao_manual");
  assert.equal(result.decisionReason, undefined);
});

test("missing operation date does not bypass bank signature review", () => {
  const result = aggregateRisk(complete(), null, now);
  assert.equal(result.status, "revisao_manual");
});

test("risk above 60 is automatically rejected as fraud", () => {
  const result = aggregateRisk([{ ...signal("layout", 1, 0.61), passou: false }], now.toISOString(), now);
  assert.equal(result.status, "fraude");
});

test("a future transaction date is rejected", () => {
  const future = new Date(now.getTime() + 60_000).toISOString();
  const result = aggregateRisk(complete(), future, now);
  assert.equal(result.status, "rejeitado");
  assert.equal(result.decisionReason, "Comprovativo emitido há mais de 48 horas");
});

test("ByteRange that excludes trailing bytes vetoes the document", async () => {
  const buffer = Buffer.alloc(100, 0x20);
  buffer.write("/ByteRange [0 10 20 70]", 0, "latin1");
  const ctx = {
    buffer, text: "documento bancário válido", empresaId: "company",
    parsed: {} as AuditContext["parsed"],
    metadata: { producer: null, creator: null, author: null, creationDate: null, modificationDate: null },
    sha256: "0".repeat(64), supabase: {} as AuditContext["supabase"], assinaturaIntegra: false,
  } satisfies AuditContext;
  const result = await binarySignatureSignal.run(ctx);
  assert.equal(result.veto, true);
  assert.match(result.evidencia, /Modificação binária detetada/);
});

test("ByteRange alone is not bank authentication", async () => {
  const buffer = Buffer.alloc(100, 0x20);
  buffer.write("/ByteRange [0 10 20 80]", 0, "latin1");
  const ctx = {
    buffer, text: "documento bancário válido", empresaId: "company",
    parsed: {} as AuditContext["parsed"],
    metadata: { producer: null, creator: null, author: null, creationDate: null, modificationDate: null },
    sha256: "0".repeat(64), supabase: {} as AuditContext["supabase"], assinaturaIntegra: false,
  } satisfies AuditContext;
  const result = await binarySignatureSignal.run(ctx);
  assert.equal(result.passou, false);
  assert.equal(result.peso, 1);
  assert.equal(result.scoreRisco, 0.01);
  assert.match(result.evidencia, /CMS e cadeia de confiança bancária ainda não foram verificados/);
});
