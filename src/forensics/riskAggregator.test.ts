import test from "node:test";
import assert from "node:assert/strict";
import { aggregateRisk } from "./riskAggregator.js";
import { binarySignatureSignal } from "./binarySignatureSignal.js";
import type { AuditContext } from "./types.js";

const now = new Date("2026-12-19T12:00:00.000Z");
const signal = (peso: number, scoreRisco: number) => ({
  id: "layout", passou: false, peso, scoreRisco, evidencia: "test", categoria: "layout" as const,
});

test("veto always returns fraud with authenticity score 5", () => {
  const result = aggregateRisk([{ ...signal(1, 1), veto: true }], now.toISOString(), now);
  assert.equal(result.status, "fraude");
  assert.equal(result.scoreAutenticidade, 5);
});

test("noisy-OR at 25 percent requires manual review", () => {
  const result = aggregateRisk([signal(0.5, 0.5)], now.toISOString(), now);
  assert.equal(result.risco, 25);
  assert.equal(result.status, "revisao_manual");
  assert.equal(result.scoreAutenticidade, 75);
});

test("low risk and recent operation is automatically document-approved", () => {
  const result = aggregateRisk([], now.toISOString(), now);
  assert.equal(result.status, "aprovado");
  assert.equal(result.scoreAutenticidade, 100);
});

test("low risk but older than 48 hours is marked as old receipt", () => {
  const old = new Date(now.getTime() - 49 * 60 * 60 * 1000).toISOString();
  const result = aggregateRisk([], old, now);
  assert.equal(result.status, "talao_antigo");
});

test("missing operation date never auto-approves", () => {
  const result = aggregateRisk([], null, now);
  assert.equal(result.status, "revisao_manual");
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
