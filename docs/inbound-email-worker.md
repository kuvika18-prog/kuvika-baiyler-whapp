# Kuvika inbound email worker

The worker is isolated from the existing WhatsApp durable queue.

## Files

- `src/queue/emailReceiptWorker.ts`: claims email jobs, downloads PDFs from the private `kuvika-receipts` bucket, reuses `filterBankPdf`, `parseAngolaBankReceipt` and `auditReceipt`, then persists through the atomic `persist_email_receipt` RPC.
- `src/server.ts`: starts and stops the email worker with the existing server lifecycle.
- `src/filters/documentFilter.ts`: preserves extracted text for readable PDFs that fail the bank-keyword threshold, so the worker can store a rejection decision instead of silently discarding the document.

## Required rollout flag

Set `EMAIL_RECEIPT_WORKER_ENABLED=true` only after the SQL migration and Edge Function are deployed. Until then, the worker remains disabled and does not poll missing RPCs.

Existing backend secrets remain server-side:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `WHATSAPP_AUTH_ENCRYPTION_KEY`

## Behaviour

- One queue job per Resend email attachment ID.
- Queue identity: company + Resend email ID + attachment ID.
- Multi-PDF emails are processed independently.
- Corrupt, unreadable or oversized PDFs are marked failed and retried with exponential backoff; the original PDF is not deleted.
- A repeated job returns the already-created receipt rather than incrementing quota twice.
- Duplicate bank reference or SHA-256 is marked `duplicate`.
- Email quota is consumed by the dedicated `email_receipt_usage` counter in the database RPC; the WhatsApp reservation RPC is never called.
- Quota-exceeded receipts retain the PDF and forensic result. After an upgrade, the service-role backend can call `release_quota_exceeded_email_receipts(p_company_id, p_limit)`.
- The worker never calls Resend send APIs and never sends an automatic email reply.

## CI

The backend CI workflow for this branch completed successfully: Typecheck, Build and Parser tests all passed.
