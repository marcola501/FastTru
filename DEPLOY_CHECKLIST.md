# DEPLOY_CHECKLIST.md — Guia de Go-Live & Hardening (BarberQueue)

Passo a passo auditado pós-pentest para publicar o **BarberQueue** em produção (**Supabase** + **GitHub Pages** ou **Firebase Hosting / Google Cloud** + **Stripe Live Mode**).

---

## 1. Supabase de Produção (Migrações `0001`–`0005`, Auth, Secrets e Edge Functions)

1. Autentique a CLI e vincule o projeto de produção:
   ```bash
   supabase login
   supabase link --project-ref <SEU_PROJECT_REF>
   ```

2. Aplique todas as migrações SQL (`0001`, `0002`, `0003`, `0004` e `0005_security_hardening.sql`) no banco remoto (via CLI ou Supabase MCP):
   ```bash
   supabase db push
   ```
   *(Opcional — valide a suíte transacional RLS/Triggers sem persistir dados de teste:)*
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/rls_security.sql
   ```

3. Configure os Secrets de produção das Edge Functions (política CORS **fail-closed**: `localhost` permanece bloqueado a menos que `ALLOW_LOCALHOST_CORS=true`):
   ```bash
   supabase secrets set \
     SITE_URL=https://marcola501.github.io/FastTru \
     ALLOW_LOCALHOST_CORS=false \
     STRIPE_SECRET_KEY=<STRIPE_LIVE_SECRET_KEY> \
     STRIPE_WEBHOOK_SECRET=<STRIPE_LIVE_WEBHOOK_SECRET> \
     STRIPE_PRICE_ID_MONTHLY=price_xxxxxxxxxxxxxxxxxxxxxxxx \
     STRIPE_PRICE_ID_YEARLY=price_yyyyyyyyyyyyyyyyyyyyyyyy
   ```
   *(Ao migrar para Firebase Hosting ou domínio próprio, atualize `SITE_URL` para `https://<SEU_PROJETO>.web.app` ou seu domínio final. O Supabase injeta `SUPABASE_URL`, `SUPABASE_ANON_KEY` e `SUPABASE_SERVICE_ROLE_KEY` automaticamente no runtime das Edge Functions.)*

4. No painel **Supabase Dashboard → Authentication**:
   - **URL Configuration → Site URL:** `https://marcola501.github.io/FastTru` (ou `https://<SEU_PROJETO>.web.app` no Firebase)
   - **URL Configuration → Redirect URLs:** `https://marcola501.github.io/FastTru/**` (necessário para confirmação de e-mail e recuperação de senha `#type=recovery`)
   - **SMTP Customizado (Resend/Brevo):** configurar provedor próprio para evitar o limite padrão do Supabase (HTTP 429).
   - **Attack Protection / Password Security:** ativar **Leaked Password Protection (HaveIBeenPwned)** e exigir confirmação de e-mail (**Confirm email = ON**).
   - **Rate Limits:** revisar limites de envio de e-mail/Auth e considerar habilitar **Cloudflare Turnstile (CAPTCHA)** tanto em **Authentication → Bot and Abuse Protection** quanto como camada adicional anti-bot para tráfego público intenso.

5. Faça o deploy das 3 Edge Functions:
   ```bash
   supabase functions deploy create-checkout-session
   supabase functions deploy create-portal-session
   supabase functions deploy stripe-webhook --no-verify-jwt
   ```
   > `--no-verify-jwt` deve ser usado **somente** em `stripe-webhook` (autenticado pela assinatura HMAC `stripe-signature` e protegido por idempotência na tabela `public.stripe_events`).

6. Rode a auditoria de segurança e performance do banco:
   ```bash
   supabase db advisors --level warning
   ```

---

## 2A. Hospedagem Atual — GitHub Pages (`?slug=<slug>`)

1. Verifique em `js/config.js` que apenas valores públicos estão preenchidos (`supabaseUrl`, `supabaseAnonKey`) e deixe `siteUrl` vazio (`''`) para resolução automática de subpath no GitHub Pages.
2. Valide o build e os testes antes de publicar na branch `main`:
   ```bash
   node scripts/build-public.mjs && node --test tests/*.test.mjs
   ```
3. Valide no navegador:
   - Landing page SaaS limpa (sem expor tenants nem botão Sandbox): `https://marcola501.github.io/FastTru/`
   - Rota pública de cliente: `https://marcola501.github.io/FastTru/?slug=<slug-da-barbearia>`
   - Rota 404 amigável: `https://marcola501.github.io/FastTru/?slug=slug-inexistente`

---

## 2B. Google Cloud / Firebase Hosting (Opcional / Futuro — `build-public` + `firebase deploy`)

1. Em `js/config.js`, defina `siteUrl` para `https://<SEU_PROJETO>.web.app` (ou domínio customizado) se desejar forçar o host canônico.
2. Gere o bundle estático limpo `dist/` (contendo exclusivamente `index.html`, `css/`, `js/`, `robots.txt` e `sitemap.xml` sem scripts inline, compatível com a política `Content-Security-Policy: script-src 'self'`):
   ```bash
   node scripts/build-public.mjs
   node --test tests/*.test.mjs
   ```

3. Autentique no Firebase CLI e selecione o projeto Google Cloud:
   ```bash
   npx firebase-tools login
   npx firebase-tools use <SEU_FIREBASE_PROJECT_ID>
   ```

4. Publique o diretório isolado `dist/` (`firebase.json` aplica `"public": "dist"`, rewrite `/b/** -> /index.html`, `Content-Security-Policy`, `Strict-Transport-Security`, `Permissions-Policy`, `X-Content-Type-Options`, `X-Frame-Options` e `Referrer-Policy`):
   ```bash
   npx firebase-tools deploy --only hosting
   ```

5. Valide no navegador:
   - Landing page SaaS limpa (sem expor tenants): `https://<SEU_PROJETO>.web.app/`
   - Rota pública de cliente: `https://<SEU_PROJETO>.web.app/b/<slug-da-barbearia>`
   - Rota 404 amigável: `https://<SEU_PROJETO>.web.app/b/slug-inexistente`

---

## 3. Virada do Stripe: Test Mode → Live Mode

- [ ] **Ativar conta Live no Stripe:** concluir verificação cadastral/bancária no Stripe Dashboard e sair do **Test mode**.
- [ ] **Criar Produtos e Preços em Live Mode:** criar os planos Mensal e Anual em **Product Catalog** (modo Live) e copiar os novos IDs `price_...` (`STRIPE_PRICE_ID_MONTHLY` e `STRIPE_PRICE_ID_YEARLY`).
- [ ] **Configurar o Customer Portal em Live Mode:** em **Settings → Billing → Customer portal**, habilitar troca de plano (Mensal ↔ Anual), cancelamento e atualização de forma de pagamento e salvar a configuração Live.
- [ ] **Cadastrar o Endpoint de Webhook de Produção:** em **Developers → Webhooks → Add destination** (modo Live):
  - **Endpoint URL:** `https://<SEU_PROJECT_REF>.supabase.co/functions/v1/stripe-webhook`
  - **Versão da API:** manter alinhada com `2024-06-20` (o webhook também suporta payloads `2025+` com `items.data[0].current_period_end`).
  - **Eventos selecionados:**
    - `checkout.session.completed`
    - `customer.subscription.updated`
    - `customer.subscription.deleted`
    - `invoice.payment_failed`
  - Copiar o **Signing secret** (`whsec_...`) gerado para esse endpoint Live.
- [ ] **Atualizar Secrets no Supabase:** atualizar `STRIPE_SECRET_KEY` (`sk_live_...`), `STRIPE_WEBHOOK_SECRET` (`whsec_...`), `STRIPE_PRICE_ID_MONTHLY` e `STRIPE_PRICE_ID_YEARLY` via `supabase secrets set`.
- [ ] **Smoke Test Real:** realizar uma assinatura real (ou com cupom de 100%/reembolso imediato), confirmar ativação automática em `barbershops.subscription_status = 'active'` + registro em `stripe_events` nos logs de `stripe-webhook`, verificar bloqueio HTTP `409` contra checkout duplicado e testar abertura do **Stripe Customer Portal**.
