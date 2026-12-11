# DEPLOY_CHECKLIST.md — Guia de Go-Live (BarberQueue)

Passo a passo enxuto para publicar o **BarberQueue** em produção (**Supabase** + **Firebase Hosting / Google Cloud** + **Stripe Live Mode**).

---

## 1. Supabase de Produção (Migrações, Secrets e Edge Functions)

1. Autentique a CLI e vincule o projeto de produção:
   ```bash
   supabase login
   supabase link --project-ref <SEU_PROJECT_REF>
   ```

2. Aplique todas as migrações SQL (`0001`, `0002`, `0003`) no banco remoto:
   ```bash
   supabase db push
   ```

3. Configure os Secrets de produção das Edge Functions (substitua pelo domínio real do Firebase Hosting e chaves do Stripe):
   ```bash
   supabase secrets set \
     SITE_URL=https://<SEU_PROJETO>.web.app \
     ALLOW_LOCALHOST_CORS=false \
     STRIPE_SECRET_KEY=<STRIPE_LIVE_SECRET_KEY> \
     STRIPE_WEBHOOK_SECRET=<STRIPE_LIVE_WEBHOOK_SECRET> \
     STRIPE_PRICE_ID_MONTHLY=price_xxxxxxxxxxxxxxxxxxxxxxxx \
     STRIPE_PRICE_ID_YEARLY=price_yyyyyyyyyyyyyyyyyyyyyyyy
   ```
   *(O Supabase injeta `SUPABASE_URL`, `SUPABASE_ANON_KEY` e `SUPABASE_SERVICE_ROLE_KEY` automaticamente no runtime das Edge Functions.)*

4. No painel **Supabase Dashboard → Authentication → URL Configuration**:
   - **Site URL:** `https://<SEU_PROJETO>.web.app`
   - **Redirect URLs:** `https://<SEU_PROJETO>.web.app/**`

5. Faça o deploy das 3 Edge Functions:
   ```bash
   supabase functions deploy create-checkout-session
   supabase functions deploy create-portal-session
   supabase functions deploy stripe-webhook --no-verify-jwt
   ```
   > `--no-verify-jwt` deve ser usado **somente** em `stripe-webhook` (autenticado pela assinatura HMAC `stripe-signature`).

6. Rode a auditoria de segurança do banco:
   ```bash
   supabase db advisors --level warning
   ```

---

## 2. Google Cloud / Firebase Hosting (`firebase deploy`)

1. Verifique em `js/config.js` que apenas valores públicos estão preenchidos:
   - `supabaseUrl`: `https://<SEU_PROJECT_REF>.supabase.co`
   - `supabaseAnonKey`: chave `anon` pública do projeto
   - `siteUrl`: `https://<SEU_PROJETO>.web.app` (ou domínio customizado)

2. Autentique no Firebase CLI e selecione o projeto Google Cloud:
   ```bash
   npx firebase-tools login
   npx firebase-tools use <SEU_FIREBASE_PROJECT_ID>
   ```

3. Publique o front-end estático (o arquivo `firebase.json` já aplica o rewrite `/b/** -> /index.html`, ignora `supabase/` e `tests/`, e injeta `X-Content-Type-Options`, `X-Frame-Options` e `Referrer-Policy`):
   ```bash
   npx firebase-tools deploy --only hosting
   ```

4. Valide no navegador:
   - Painel raiz: `https://<SEU_PROJETO>.web.app/`
   - Rota pública de cliente: `https://<SEU_PROJETO>.web.app/b/<slug-da-barbearia>`
   - Rota 404 amigável: `https://<SEU_PROJETO>.web.app/b/slug-inexistente`

---

## 3. Virada do Stripe: Test Mode → Live Mode

- [ ] **Ativar conta Live no Stripe:** concluir verificação cadastral/bancária no Stripe Dashboard e desativar a chave **Test mode**.
- [ ] **Criar Produtos e Preços em Live Mode:** criar os planos Mensal e Anual em **Product Catalog** (modo Live) e copiar os novos IDs `price_...` (`STRIPE_PRICE_ID_MONTHLY` e `STRIPE_PRICE_ID_YEARLY`).
- [ ] **Configurar o Customer Portal em Live Mode:** em **Settings → Billing → Customer portal**, habilitar cancelamento e atualização de forma de pagamento e salvar a configuração Live.
- [ ] **Cadastrar o Endpoint de Webhook de Produção:** em **Developers → Webhooks → Add destination** (modo Live):
  - **Endpoint URL:** `https://<SEU_PROJECT_REF>.supabase.co/functions/v1/stripe-webhook`
  - **Eventos selecionados:**
    - `checkout.session.completed`
    - `customer.subscription.updated`
    - `customer.subscription.deleted`
    - `invoice.payment_failed`
  - Copiar o **Signing secret** (`whsec_...`) gerado para esse endpoint Live.
- [ ] **Atualizar Secrets no Supabase:** atualizar `STRIPE_SECRET_KEY` (`sk_live_...`), `STRIPE_WEBHOOK_SECRET` (`whsec_...`), `STRIPE_PRICE_ID_MONTHLY` e `STRIPE_PRICE_ID_YEARLY` via `supabase secrets set`.
- [ ] **Smoke Test Real:** realizar uma assinatura real (ou com cupom de 100%/reembolso imediato), confirmar ativação automática em `barbershops.subscription_status = 'active'` nos logs de `stripe-webhook` e testar abertura do **Stripe Customer Portal**.
