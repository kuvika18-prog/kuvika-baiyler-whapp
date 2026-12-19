# KUVIKA — Plano de migração e deployment

## Princípios

- Não criar serviços Railway durante a Fase 1.
- Não alterar produção nem apagar módulos atuais.
- Branches e PRs para alterações estruturais.
- Manter o Gateway atual operacional até validação do substituto.
- Não migrar schema sem snapshot/backup, plano de rollback e verificação de policies.

## Etapas

### 0. Baseline (concluída nesta auditoria)
- Inspecionados os dois repositórios em main.
- Inspecionada estrutura, migrations, policies e buckets Supabase.
- Inspecionado ambiente Railway e deployment mais recente.
- Netlify da conta atual do proprietário não foi verificada por integração.

### 1. Fechar gaps críticos
- Filtrar membership ativa no frontend e escolher tenant explicitamente.
- Incluir tenant nas query keys.
- Definir RBAC granular no backend.
- Rever logging e sanitização de erros.
- Testes cross-tenant e de acesso a Storage.
- Cifrar auth_state e preparar rotação de chaves.
- Definir lease distribuído antes de qualquer réplica adicional.

### 2. Modularizar sem separar processos
- Extrair shared-types, event-contracts, audit-engine, database adapters, security e logger como packages internos.
- Manter os pontos de entrada atuais e contratos HTTP.
- Adicionar testes de regressão sobre sessão, ingestão, parser e persistência.

### 3. Fila persistente e processamento
- Selecionar mecanismo após comparação de Supabase Queues/Postgres-backed jobs e alternativa externa.
- Criar tabela/queue e outbox.
- Gateway publica jobs e responde rapidamente.
- Migrar consumo para worker em shadow/canary, comparar resultados e ativar gradualmente.
- Definir DLQ, retry/backoff, métricas de idade e backlog.

### 4. Gateway distribuído
- Implementar lease por company_id com fencing token.
- Testar crash, lease expiry, rolling deploy e recuperação.
- Só então considerar mais de uma réplica e separar serviço Railway.

### 5. Serviços e deployments
- API, Gateway, Receipt Worker e Notification Worker têm deploys independentes.
- Variáveis de ambiente separadas e mínimo privilégio.
- Health/readiness, logs estruturados, métricas, alertas e limites por tenant.
- Rollback testado e migrations compatíveis N/N-1.

## Railway — estado observado

Projeto `accurate-purpose`, ambiente `production`, um serviço `kuvika-baiyler-whapp`, branch `main`, uma réplica em `ams`, deployment mais recente `SUCCESS` no commit `cf98002a09b9`. Existe volume `kuvika-whatsapp-persistent` de 500 MB montado em `/data`. Nenhuma alteração staged foi observada. O volume deve ser preservado e a finalidade real do mount deve ser confirmada antes de alterações.

O deployment SUCCESS confirma o estado reportado pela Railway, não o ciclo funcional integral de mensagens/PDF nem a ligação efetiva de cada sessão.

## Netlify — limite de verificação

O repositório frontend contém `netlify.toml` com build `bun run build` e publish `dist/client`. A CI do GitHub passou no commit observado. A conta Netlify atual do proprietário é diferente da integração anterior e não foi inspecionada. Confirmar na conta correta: site associado ao repositório/branch, build command, publish directory, variáveis VITE, domínio, deploy publicado e logs.

## Gate de produção

Não avançar de etapa sem: CI verde, testes tenant A/B, testes de sessão e reconexão, teste de idempotência, validação de Storage/RLS, smoke tests e aprovação explícita do rollout.
