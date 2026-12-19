# KUVIKA — Inventário de alterações por repositório

## Backend: `kuvika18-prog/kuvika-baiyler-whapp`

### Preservar
- `src/whatsapp/sessionManager.ts`: gestão de ciclo de vida Baileys, QR, pairing e reconexão.
- `src/whatsapp/supabaseAuth.ts`: adaptador de estado Baileys para persistência.
- `src/routes/api.ts`: integração HTTP atual, sujeita a endurecimento RBAC.
- `src/whatsapp/messageHandler.ts`, filtros, parsers, auditoria e persistência existentes.
- Migrações atuais; não reescrever nem reaplicar sem reconciliar o histórico.

### Alterações necessárias
1. Criar módulos internos `authz`, `tenant-context`, `session-ownership`, `events`, `queue`, `receipt-processing`, `notifications`.
2. Adicionar RBAC e validação uniforme de membership ativa nas rotas.
3. Implementar cifragem aplicacional de credenciais Baileys.
4. Implementar lease distribuído/fencing para ownership de sessão.
5. Extrair contratos de eventos versionados e idempotência.
6. Substituir PQueue como fonte de verdade por jobs persistentes e outbox.
7. Tratar duplicados como sucesso idempotente e não como erro de processamento.
8. Adicionar testes de autorização tenant A/B, concorrência, restart e replay.
9. Rever logs para nunca registar QR, auth state, tokens ou dados integrais de comprovativos.
10. Criar comandos de execução por processo quando os módulos forem extraídos; manter um único deploy até os testes provarem compatibilidade.

## Frontend: `kuvika18-prog/kuvika`

### Preservar
- React/TanStack e rotas existentes.
- Supabase Auth e acesso ao Supabase externo com publishable key.
- Realtime de comprovativos e dashboard atual.

### Alterações necessárias
1. Filtrar memberships por `link_status = 'ativo'`.
2. Introduzir seleção explícita de empresa quando o utilizador tiver mais de uma associação.
3. Incluir `company_id` em todas as query keys do TanStack Query.
4. Limpar/invalidar cache e canais Realtime na mudança de tenant e logout.
5. Encaminhar operações sensíveis e gestão de sessões pela API, com RBAC no servidor.
6. Manter Supabase publishable key no browser; nunca introduzir service_role em `VITE_*`.
7. Validar que os signed URLs são solicitados para objetos pertencentes ao tenant selecionado.
8. Criar testes de isolamento de cache e troca de tenant.

## Dados / políticas

### Tabelas tenant-owned identificadas
`companies`, `company_members`, `company_settings`, `whatsapp_connections`, `whatsapp_sessions`, `whatsapp_auth_state`, `bank_accounts`, `bank_statements`, `bank_transactions`, `receipts`, `reconciliations`, `audit_logs`, `accountant_invites`, `pagamentos_assinaturas`, `solicitacoes_contabilista` e outras tabelas empresariais de contabilista/comissões.

### Policies-alvo a validar/implementar
- SELECT: membership ativa na empresa, ou privilégio administrativo estritamente definido.
- INSERT: papel adequado e `company_id` pertencente ao utilizador.
- UPDATE: condição equivalente em `USING` e `WITH CHECK`, impedindo reatribuição de tenant.
- DELETE: owner/manager apenas quando a operação de negócio permitir.
- Storage: bucket correto e primeiro segmento do path igual a uma empresa autorizada.
- `whatsapp_auth_state`: negar completamente acesso a anon/authenticated; apenas backend privilegiado, com cifragem aplicacional.
- Relações de reconciliação: garantir por constraints que receipt e bank transaction pertencem à mesma empresa.

A lista é um inventário inicial, não uma instrução para aplicar policies uniformes. As tabelas administrativas, globais e contabilísticas exigem regras próprias.

## Deployment

### Railway
Manter o serviço atual como baseline. Antes de separar processos: fila persistente, ownership distribuído, cifragem, contratos, métricas, readiness e rollback. Criar serviços em ambiente controlado, sem remover ou desligar o atual. Migrar tráfego por canary.

### Netlify
A configuração versionada atual indica `bun run build` e `dist/client`. Na conta Netlify correta, confirmar associação GitHub, branch, build settings, variáveis, domínio e logs. A conta atual não foi auditada nesta fase.
