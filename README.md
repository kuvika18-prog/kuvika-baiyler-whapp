# Kuvika Baileys Engine

Backend Node.js/TypeScript do Kuvika para gerir sessões WhatsApp multi-tenant e processar comprovativos.

## Estado desta primeira entrega

- Configuração TypeScript/ESM e dependências.
- Cliente Supabase exclusivo do servidor.
- Persistência do estado de autenticação Baileys em `public.whatsapp_sessions`.
- Cache de chaves em memória e serialização das gravações por empresa.
- `SessionManager` com uma sessão por UUID `empresa_id`, QR Code em Data URL e estado da sessão.
- Migração SQL com RLS que bloqueia o acesso de `anon` e `authenticated`; apenas o backend com service-role pode aceder.

## Requisitos

- Node.js 20.18 ou superior.
- Projeto Supabase externo.
- A tabela de empresas/perfis e o mecanismo de autorização do Kuvika devem existir antes de expor endpoints de gestão de sessões.

## Configuração

1. Copie `.env.example` para `.env` localmente ou configure as variáveis no Railway.
2. Defina `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY`. A service-role key é segredo de backend: nunca usar no frontend, nunca prefixar com `VITE_` e nunca colocar no Git.
3. Execute `supabase/migrations/0001_whatsapp_sessions.sql` no SQL Editor do Supabase externo.
4. Instale e valide:

```bash
npm install
npm run typecheck
npm run build
```

## Segurança e limites

- O backend deve validar a autorização do utilizador e a associação à empresa antes de qualquer operação de sessão. O `empresa_id` recebido numa futura rota não pode ser considerado confiável sem essa verificação.
- A tabela contém credenciais sensíveis do WhatsApp. O acesso do navegador é bloqueado por RLS; somente o backend com service-role deve ler/escrever.
- Não registe QR Codes, credenciais, conteúdo de comprovativos ou chaves em logs.
- O cache em memória é local a cada processo. Para múltiplas réplicas Railway, será necessário garantir afinidade/leader por empresa ou um mecanismo distribuído de lock para impedir duas instâncias Baileys da mesma empresa.
- Baileys usa um protocolo não oficial do WhatsApp; a estabilidade e a conformidade operacional devem ser avaliadas antes de produção.

## Próximos módulos

A API Express autenticada, o emparelhamento por código, o handler de mensagens, a fila limitada de PDFs e o parser/antifraude serão implementados em etapas seguintes. Esta entrega não declara o serviço pronto para produção.
