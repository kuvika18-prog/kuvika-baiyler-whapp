# KUVIKA — Arquitetura-alvo e auditoria (Fase 1)

**Estado:** proposta técnica baseada na inspeção de `main` em 2026-12-19.  
**Branch de documentação:** `docs/phase-1-architecture-audit`  
**Não é autorização para alterar produção nem para criar novos serviços.**

## 1. Decisões

- KUVIKA é um SaaS multiempresa. O tenant é a empresa (`companies.id`), não o utilizador.
- Preservar o Supabase externo existente como plano de dados e identidade.
- Preservar os dois repositórios durante a primeira transição. Não fazer monorepo agora.
- Separar responsabilidades em módulos internos antes de criar mais processos Railway.
- Manter o serviço Baileys atual como único proprietário das sessões até existir coordenação distribuída validada.
- Nenhuma auditoria heurística deve ser apresentada como confirmação bancária.

## 2. Arquitetura de destino

```mermaid
flowchart TB
  Browser[React Web / Netlify] -->|JWT Supabase| API[Kuvika API]
  API --> Auth[Supabase Auth]
  API --> DB[(Supabase PostgreSQL)]
  API --> Storage[(Supabase Storage privado)]
  API --> RT[Supabase Realtime]
  WA[WhatsApp Gateway / Baileys] -->|eventos tipados| Queue[(Fila persistente)]
  Queue --> Worker[Receipt Worker]
  Worker --> Audit[Audit Engine package]
  Worker --> DB
  Worker --> Storage
  Worker --> Notify[Notification Worker]
  Notify --> WA
  DB --> RT
  RT --> Browser
  API --> DB
```

## 3. Topologia operacional proposta

| Componente | Responsabilidade | Execução inicial |
|---|---|---|
| Web | Dashboard e interação | Netlify, repositório `kuvika` |
| API | Autenticação, autorização, empresas, utilizadores, configurações e operações | Módulo/API no backend atual; serviço dedicado quando justificado |
| WhatsApp Gateway | Sessões Baileys, QR/pairing, mensagens e ownership de sessão | Processo Railway dedicado após migração gradual |
| Receipt Worker | Download/validação/parsing/persistência | Worker independente quando fila persistente estiver pronta |
| Audit Engine | Regras puras, evidências, score, certificado | Pacote TypeScript partilhado |
| Notification Worker | Entrega, retries e estado das notificações | Worker independente quando necessário |
| PostgreSQL | Dados, tenant, jobs/outbox, auditoria | Supabase externo |
| Storage | PDFs e documentos privados | Supabase Storage externo |

Não criar um serviço Railway por módulo/ficheiro. Os limites de serviço devem corresponder a processos com ciclo de vida, escalabilidade e isolamento operacional diferentes.

## 4. Fluxos e fronteiras

1. O Browser autentica-se com Supabase Auth.
2. A API valida o JWT com Supabase Auth e resolve membership ativa e permissões no servidor.
3. O Browser não escolhe livremente o tenant: a API confirma a associação e o papel.
4. O Gateway associa uma sessão a um único `company_id` e adquire um lease distribuído antes de iniciar o socket.
5. Mensagens recebidas geram eventos versionados e idempotentes; o Gateway não executa auditoria pesada.
6. O Worker consome jobs persistentes, valida ficheiro e processa em background.
7. O Audit Engine produz evidências e classificação; a confirmação de pagamento requer evidência bancária fiável.
8. O Worker persiste documento e resultado; uma outbox garante notificação posterior.
9. O frontend recebe alterações via Realtime, mantendo RLS como fronteira de segurança.

## 5. Invariantes multi-tenant

- Todas as entidades empresariais têm `company_id NOT NULL` e FK para `companies(id)`.
- Todas as relações entre duas entidades tenant-owned devem validar que os dois `company_id` coincidem, idealmente com FKs compostas.
- RLS habilitada em todas as tabelas expostas; policies por papel e membership ativa.
- API valida o tenant em cada operação; nunca confia num `company_id` isolado vindo do browser.
- Storage usa prefixo `{company_id}/...` e policies validam o primeiro segmento como UUID e membership.
- Credenciais Baileys são server-only, cifradas na aplicação e nunca enviadas ao frontend.
- Uma sessão ativa por empresa, garantida por lease/lock distribuído com fencing token.
- Idempotência por `company_id + provider_message_id` e por evento/job.
- Logs incluem tenant ID quando seguro, mas não incluem tokens, QR, auth state, conteúdo financeiro ou URLs assinadas.

## 6. Estratégia de evolução

A transição é incremental e compatível:
- Fase A: documentação, testes de isolamento, contratos e baseline.
- Fase B: extrair tipos/eventos e engine para packages internos sem alterar comportamento.
- Fase C: introduzir fila persistente e outbox; manter o handler antigo como produtor compatível.
- Fase D: mover processamento para worker e validar em ambiente controlado.
- Fase E: introduzir ownership distribuído e separar Gateway; manter apenas um owner por empresa.
- Fase F: API consolidada e serviços adicionais conforme métricas.
- Fase G: canary, validação multiempresa e rollout progressivo.

Cada etapa exige testes, observabilidade, rollback e confirmação antes de alterar produção.
