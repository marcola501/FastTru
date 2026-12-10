# BarberQueue — Micro SaaS de Fila & Vitrine (Supabase + Stripe)

Micro SaaS para gestão de fila de atendimento por ordem de chegada (**FIFO**) com cálculo de espera **$M/D/k$**, vitrine personalizável de barbearia, sincronização em tempo real (**Supabase Realtime**), autenticação de proprietário (**Supabase Auth**), upload de ícone circular (**Supabase Storage**) e assinatura recorrente (**Stripe Checkout + Customer Portal + Webhooks**).

---

## Estrutura do Projeto

- `index.html` — Estrutura semântica HTML5, CSS utilitário local, barra de autenticação/tempo real, cabeçalho hero circular, abas, fila, modais e *toasts*.
- `tailwind.config.js` / `css/tailwind.css` / `css/styles.css` — Camada utilitária Tailwind CSS local e variáveis CSS de tema dinâmico (`--brand-accent`, `--brand-accent-rgb`).
- `js/config.js` — Configuração pública do front-end (`supabaseUrl`, `supabaseAnonKey`, `storageBucket: 'shop-logos'`). **Nunca** armazena chaves secretas.
- `js/supabaseClient.js` — Cliente Supabase compatível com GoTrue Auth, PostgREST, Storage, Edge Functions e Realtime WebSocket (com modo Sandbox local opcional `?sandbox=1` para testes offline com RLS emulado).
- `js/storage.js` — Repositório relacional mapeando `barbershops`, `services`, `products` e `queue_entries` para o estado da aplicação, omitindo colunas sensíveis de cobrança em todas as escritas do cliente.
- `js/realtime.js` — Canal **Supabase Realtime** (`postgres_changes`) em `barbershops` e `queue_entries`.
- `js/billing.js` — Avaliação de vigência da assinatura (`isSubscriptionActive`) e invocação das Edge Functions do Stripe Checkout e Customer Portal.
- `js/rbac.js` — Controle de acesso por papel (`owner` autenticado vs `client` público somente leitura) combinado com bloqueio por assinatura inativa/cancelada.
- `js/queueAlgorithm.js` — Algoritmo determinístico **$M/D/k$** (`computeQueueSchedule`, `previewNewEntry`).
- `js/imageUtils.js` — Recorte centralizado 1:1 e redimensionamento `256x256` JPEG (`Blob`) antes do upload ao bucket `shop-logos`.
- `js/ui.js` / `js/app.js` — Renderização com escape contra XSS (`escapeHtml`), login/cadastro do dono, seção **Assinatura & Plano**, Página Pública (`?slug=<slug>` ou `/b/:slug`) e atualização automática.
- `supabase/migrations/0001_barberqueue_schema.sql` — Schema Postgres, índices, RLS em 100% das tabelas, trigger de bloqueio de colunas de cobrança, publicação Realtime e bucket `shop-logos`.
- `supabase/functions/create-checkout-session/index.ts` — Edge Function autenticada para criar sessão de assinatura no Stripe Checkout (`monthly` / `yearly`).
- `supabase/functions/create-portal-session/index.ts` — Edge Function autenticada para abrir o Stripe Customer Portal.
- `supabase/functions/stripe-webhook/index.ts` — Edge Function de Webhook do Stripe com validação criptográfica obrigatória de `stripe-signature` (`constructEventAsync`) e atualização via `SUPABASE_SERVICE_ROLE_KEY`.
- `tests/core.test.mjs` & `tests/etapa2.test.mjs` — Suíte de 17 testes automatizados (M/D/k, RBAC, Billing, RLS, auditoria SQL/Webhook e varredura de segredos).

---

## Como Executar e Testar Localmente

1. Inicie um servidor HTTP estático na raiz do repositório:
   ```bash
   python3 -m http.server 8765 --bind 127.0.0.1
   ```
2. Para conectar ao seu projeto Supabase real, preencha `supabaseUrl` e `supabaseAnonKey` em [`js/config.js`](js/config.js) (ou injete `window.__BARBERQUEUE_CONFIG__`).
3. Para testar localmente sem credenciais remotas (emulando Auth, RLS, Realtime e Stripe Test Mode), acesse `http://127.0.0.1:8765/?sandbox=1`.
4. Para acessar a **Página Pública do Cliente (Somente Leitura)** sem login, use `?slug=<slug-da-barbearia>` (ou `/b/<slug>` com rewrite para `index.html`).

### Rodar Testes Automatizados

```bash
node --test tests/core.test.mjs tests/etapa2.test.mjs
```

---

## Checklist de Deploy — Supabase + Stripe (Modo Sandbox / Test Mode)

### 1. Banco de Dados, Storage e Realtime
Execute [`supabase/migrations/0001_barberqueue_schema.sql`](supabase/migrations/0001_barberqueue_schema.sql) no SQL Editor do Supabase ou via CLI:
```bash
supabase db push
```

### 2. Variáveis Públicas (Front-end — `js/config.js`)
- `supabaseUrl`: `https://<PROJECT_REF>.supabase.co`
- `supabaseAnonKey`: `<SUPABASE_PUBLIC_ANON_KEY>`

### 3. Secrets das Supabase Edge Functions (Backend)
Configure os secrets no Supabase (nunca no front-end):
```bash
supabase secrets set \
  STRIPE_SECRET_KEY=<SUA_CHAVE_SECRETA_STRIPE_TEST> \
  STRIPE_WEBHOOK_SECRET=<SEU_SIGNING_SECRET_WEBHOOK_STRIPE> \
  STRIPE_PRICE_ID_MONTHLY=price_xxxxxxxxxxxxxxxx \
  STRIPE_PRICE_ID_YEARLY=price_yyyyyyyyyyyyyyyy \
  PUBLIC_APP_URL=https://seu-dominio.com \
  ALLOWED_ORIGIN=https://seu-dominio.com
```
*(O Supabase injeta automaticamente `SUPABASE_URL`, `SUPABASE_ANON_KEY` e `SUPABASE_SERVICE_ROLE_KEY` no runtime das Edge Functions.)*

### 4. Deploy das Edge Functions
```bash
supabase functions deploy create-checkout-session
supabase functions deploy create-portal-session
supabase functions deploy stripe-webhook --no-verify-jwt
```
> `--no-verify-jwt` é utilizado **apenas** em `stripe-webhook`, pois o Stripe autentica a requisição via assinatura criptográfica HMAC no cabeçalho `stripe-signature`.

### 5. URL do Webhook no Painel do Stripe (Test Mode)
Cadastre o endpoint em **Stripe Dashboard → Developers → Webhooks**:
- **Endpoint URL:**
  ```text
  https://<PROJECT_REF>.supabase.co/functions/v1/stripe-webhook
  ```
- **Eventos obrigatórios para escutar:**
  - `checkout.session.completed`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `invoice.payment_failed`