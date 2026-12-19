# Kuvika — Phase 2 service boundaries

## Objective

Separate responsibilities without changing the working production flow in one risky cutover. Phase 1 guarantees tenant isolation, encrypted WhatsApp credentials, distributed session ownership, durable receipt jobs and idempotent persistence.

## Target runtime boundaries

- **kuvika-api**: authenticated HTTP API, membership/role checks, company-scoped dashboard and operational endpoints. It must not own Baileys sockets or execute PDF parsing.
- **kuvika-whatsapp**: Baileys sessions, encrypted auth state, session leases, inbound message handling and durable enqueue. One active socket owner per company, enforced by the existing lease/fencing mechanism.
- **kuvika-receipt-worker**: claims durable jobs, downloads private PDFs, extracts document fields, audits, persists results and emits completion events. It must not depend on an in-memory WhatsApp socket.
- **kuvika-audit-engine**: shared internal package for document normalization, provider-specific parsing and risk checks. Initially a library, not a separate network service.
- **kuvika-notification-worker**: later consumer of durable receipt events; not introduced as an always-on process until notification delivery contracts are defined.

## Event contracts

All events are versioned and carry event_id, event_type, occurred_at, company_id, aggregate_id, correlation_id, and schema_version.

Initial event names:
- whatsapp.message.received
- receipt.processing.started
- receipt.processing.completed
- receipt.audit.completed
- receipt.notification.requested

Events and jobs must be idempotent. Tenant identity is mandatory and must be checked at every persistence boundary. Never publish raw PDF content or WhatsApp credentials in events or logs; use private storage paths and opaque IDs.

## Expresse receipt profile

The parser must distinguish:
- WhatsApp sender identity (whatsapp_remote_jid, sender_push_name);
- payer/originator identity extracted from the payment document (originator_name, originator_phone);
- payment channel (multicaixa_express);
- transaction identity (provider reference, amount, currency and transaction time).

The payer phone must never be silently replaced by the WhatsApp sender. The two values have different provenance and are stored separately. Extraction is evidence, not payment confirmation. A document marked paid is not bank-confirmed unless reconciled against a trusted bank/provider source.

Provider parsers must be independently versioned and selected by document/provider signals. The existing general Angola bank parser remains the fallback. Phone extraction is conservative: only explicitly labelled phone/contact fields are accepted; do not infer a payer phone from arbitrary numeric strings.

## Safe rollout sequence

1. Extract shared types and provider parser contracts while retaining the current single deployment.
2. Add schema-compatible optional fields and test against redacted/approved document fixtures.
3. Introduce explicit process entrypoints and configuration modes; default existing start command remains backward-compatible during rollout.
4. Deploy API, WhatsApp and receipt worker separately only after health checks, queue ownership, restart behaviour and end-to-end receipt tests pass.
5. Keep rollback to the existing combined runtime available until the split is proven.

## Data protection

All receipt fields remain scoped by company_id and protected by existing RLS. Payer phone is personal data: never log it, expose it to other tenants, or include it in unredacted diagnostic output. Keep raw PDFs in private storage and apply the product retention policy.
