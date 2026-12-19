# KUVIKA — Serviços e responsabilidades

## Estado observado

O backend `kuvika-baiyler-whapp` é atualmente um único processo Express/Node.js que inicia o `SessionManager`, monta rotas `/api` e restaura sessões no arranque. O frontend é um projeto separado React/TanStack/Vite com integração direta ao Supabase e chamadas HTTP ao backend WhatsApp.

## Matriz de responsabilidades

| Serviço/módulo | Responsabilidades de destino | Dependências | Critério para separação |
|---|---|---|---|
| API | JWT, membership, RBAC, empresas, configurações e gestão de sessões por API | Supabase Auth/DB | API deve escalar sem abrir sockets WhatsApp |
| WhatsApp Gateway | Baileys, ownership, QR/pairing, reconnect, ingestão | Supabase auth state, lease, event producer | Ciclo de vida stateful e afinidade de sessão |
| Receipt Worker | Validar e processar PDF, persistir resultado | Queue, Storage, DB, Audit Engine | Escala por backlog e concorrência |
| Audit Engine | Parsing, regras, evidências e certificado | Tipos puros e dados normalizados | Pacote reutilizável, não requer servidor inicialmente |
| Notification Worker | Envio WhatsApp e notificações, retry e dead-letter | Queue/outbox, Gateway API | Entrega assíncrona e retry independente |
| Web | Dashboard, gestão e visualização | API, Auth, Realtime | Deploy separado no Netlify |
| Data platform | PostgreSQL, RLS, Storage, Realtime | Supabase externo | Fonte persistente de verdade |

## Contratos de eventos propostos

Todos os eventos incluem `event_id`, `event_type`, `schema_version`, `occurred_at`, `company_id`, `correlation_id` e `idempotency_key`. Payloads não devem incluir credenciais Baileys ou tokens.

- `whatsapp.message.received.v1`
- `receipt.processing.requested.v1`
- `receipt.processing.started.v1`
- `receipt.processing.completed.v1`
- `receipt.audit.completed.v1`
- `receipt.notification.requested.v1`
- `receipt.notification.completed.v1`
- `receipt.notification.failed.v1`

## Regras de operação

- Gateway publica rapidamente; não mantém a conexão WhatsApp bloqueada enquanto extrai PDF.
- Jobs são persistentes, com tentativas limitadas, exponential backoff, visibility timeout e dead-letter.
- Outbox transacional evita persistir resultado sem publicar evento de conclusão.
- Workers são idempotentes; repetição de job não cria comprovativos duplicados.
- Rate limits e quotas são por tenant e também globais.
- Health checks distinguem liveness, readiness e dependências.
- Não escalar horizontalmente o Gateway antes do lease distribuído e do fencing token.
