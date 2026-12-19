# KUVIKA — Segurança e isolamento multiempresa

## Controlos observados

- Supabase Auth usado pelo frontend e token Bearer validado no backend via `supabase.auth.getUser(token)`.
- Rotas WhatsApp consultam `company_members` e exigem `link_status = 'ativo'`.
- `whatsapp_auth_state` tem RLS ativa e policy explícita `false` para anon/authenticated; grants são server-only.
- Tabelas public inspecionadas têm RLS habilitada.
- Buckets `kuvika-receipts`, `kuvika-statements` e `kuvika-documents` são privados e têm policies de acesso por prefixo empresarial.
- CORS é allowlist por `CORS_ORIGINS`; Helmet está ativo.
- Chave service_role é carregada apenas no backend, não no código VITE.

## Achados prioritários

### P1 — Credenciais Baileys em JSONB sem cifragem aplicacional demonstrada
`whatsapp_auth_state.auth_state` armazena credenciais e Signal keys em JSONB. Acesso do browser é bloqueado, mas não foi encontrada cifragem de campo/envelope no código. Implementar cifragem com chave de aplicação gerida por secret manager/KMS, rotação e versão de chave antes de escalar ou ampliar acessos operacionais.

### P1 — Sem coordenação distribuída de sessão
O `SessionManager` usa Maps e locks locais ao processo. Railway atualmente executa uma réplica. Uma segunda réplica pode abrir a mesma sessão empresarial. Implementar lease distribuído, heartbeat, fencing token e recuperação antes de aumentar replicas.

### P1 — Autorização de operações WhatsApp sem RBAC granular
A API confirma membership ativa, mas `authorizeCompany` não verifica papel. Qualquer membro ativo pode, conforme as rotas atuais, consultar estado, iniciar/parar sessão ou gerar pairing code. Definir permissões: owner/manager para gestão de ligação; operador apenas para operações explicitamente permitidas.

### P1 — Frontend escolhe uma empresa implicitamente
`loadUserContext` lê memberships sem filtrar `link_status = 'ativo'` e seleciona a primeira empresa disponível. Não existe seleção explícita de tenant no fluxo inspecionado. Corrigir seleção e filtrar memberships revogadas; revalidar no servidor.

### P1 — Query cache não inclui tenant em todas as keys
`useReceipts` usa `queryKeys.receipts = ['receipts']` e subscrição Realtime é tenant-filtered. Ao trocar de empresa no mesmo browser, cache partilhada pode expor temporariamente dados anteriormente carregados. Incluir company_id em todas as query keys e limpar/invalidar cache na mudança de tenant.

### P2 — Idempotência não totalmente refletida no fluxo
Existe índice único por empresa e ID da mensagem, mas o duplicate-key pode ser tratado como erro e provocar resposta genérica de falha ao cliente. Tornar o processamento idempotente de ponta a ponta e recuperar o resultado já persistido.

### P2 — Fila é volátil
P-Queue não persiste jobs em reinícios, não tem dead-letter e não permite coordenação entre instâncias. Migrar para fila persistente/outbox.

### P2 — Proteção de credenciais no Storage e URLs assinadas
Revalidar duração de URLs, autorização antes de gerar URL e políticas de cada bucket. O frontend gera signed URL de 60 segundos; manter TTL curto.

### P2 — Regras de negócio e evidência bancária
Parser e heurísticas devem produzir indicadores e evidências. Não converter automaticamente score heurístico em confirmação bancária.

## Testes obrigatórios de segurança

- Utilizador da Empresa A não lê/escreve rows ou objetos da Empresa B.
- Membership revogada perde acesso imediatamente.
- Operador não pode gerir sessões se RBAC reservar isso a owner/manager.
- Alterar company_id no request não atravessa autorização.
- URL assinada expirada ou de outro tenant não permite acesso.
- Duas instâncias não conseguem adquirir simultaneamente o mesmo lease.
- Replay de mensagem/job não duplica comprovativo nem notificação.
- QR, credenciais, tokens e conteúdo de PDF não aparecem em logs.
