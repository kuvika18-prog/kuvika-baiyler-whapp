# KUVIKA — Auditoria e evolução de dados

## Projeto inspecionado

Supabase externo `kuvika`, região `eu-west-1`, PostgreSQL 17.12, estado `ACTIVE_HEALTHY`. A inspeção foi de metadados, estrutura, migrations e policies; nenhum schema foi alterado durante esta auditoria.

## Estrutura observada

Tabelas centrais incluem:
- Identidade/tenant: `profiles`, `companies`, `company_members`.
- Configuração: `company_settings`, `whatsapp_connections`, `whatsapp_sessions`.
- Sessões Baileys: `whatsapp_auth_state` (adicionada por migration de 19/12).
- Operações: `receipts`, `bank_accounts`, `bank_statements`, `bank_transactions`, `reconciliations`.
- Auditoria: `audit_logs`, `admin_audit_logs`.
- Administração/comercial: `planos`, `pagamentos_assinaturas`, `accountant_invites`, `accountant_referrals`, tabelas contabilísticas e de fraude.

As tabelas public inspecionadas têm RLS habilitada. As políticas existentes usam helpers no schema privado, incluindo `private.is_company_member`, `private.has_company_role` e `private.is_super_admin`.

## Sessões WhatsApp

A migration `0001_whatsapp_sessions.sql` cria `whatsapp_auth_state` com PK/FK `company_id`, `auth_state JSONB` e `updated_at`. RLS bloqueia `anon` e `authenticated`; backend usa service role. O código Baileys lê e escreve essa tabela.

A tabela legada `whatsapp_sessions` também existe no schema atual, além de `whatsapp_connections`. É necessário confirmar o propósito e consumidores antes de consolidar ou remover qualquer uma. Não assumir que são redundantes.

## Comprovativos e Storage

- `receipts` inclui `company_id`, dados extraídos, estado, caminho do ficheiro, SHA-256, metadados, certificado e identificador da mensagem WhatsApp.
- Índice único parcial observado na migration: `(company_id, whatsapp_message_id)`.
- Bucket `kuvika-receipts` é privado, limite 20 MiB; backend limita PDF a 3 MiB.
- Buckets `kuvika-statements` e `kuvika-documents` também são privados.
- Policies Storage validam prefixo empresarial e membership/papel.

## Pontos de desenho a resolver

1. **Integridade cross-tenant:** adicionar FKs compostas para garantir que relações como reconciliation receipt/transaction pertencem ao mesmo tenant, em vez de depender apenas da aplicação. Inspecionar constraints já existentes antes de criar.
2. **Idempotência:** formalizar uma tabela/job key para mensagens e trabalhos; tratar duplicate key como resultado já processado, não como falha genérica.
3. **Fila/outbox:** introduzir jobs persistentes e outbox com estado, tentativas, disponibilidade, lease e erro sanitizado.
4. **Ownership WhatsApp:** tabela de leases com company_id único, owner_instance_id, fencing_token, lease_until e heartbeat.
5. **Cifragem:** cifrar auth_state na aplicação com envelope encryption e rotação de chave; não considerar JSONB protegido apenas por RLS.
6. **Auditoria:** registar transições de estado e ator, com política de retenção e imutabilidade apropriada.
7. **Índices:** medir consultas e adicionar índices compostos que começam por company_id nas tabelas de alto volume.
8. **Realtime:** manter subscriptions filtradas por tenant e testar com dois utilizadores/empresas.
9. **Membership:** garantir unicidade e estado ativo nas associações; frontend deve selecionar membership válida explicitamente.

## Migration inventory

A API Supabase reportou 12 migrations aplicadas, incluindo schema inicial, hardening de grants, integridade de reconciliação, restrições de convites, consolidação de policies e autenticação Baileys. A migration de pipeline documental no backend declara que o schema live foi aplicado e verificado, mas não aparece no inventário de migrations reportado pelo projeto; reconciliar o histórico antes de futuras migrations.
