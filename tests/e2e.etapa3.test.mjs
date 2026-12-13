import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSubscriptionActive } from '../js/billing.js';
import { resolveSiteUrl } from '../js/config.js';
import { computeQueueSchedule } from '../js/queueAlgorithm.js';
import { ACTIONS, ROLES, assertPermission, canPerform } from '../js/rbac.js';
import { subscribeToBarbershopRealtime } from '../js/realtime.js';
import {
  callCustomerInDb,
  createBarbershopForOwner,
  createProductInDb,
  createServiceInDb,
  deleteProductInDb,
  deleteServiceInDb,
  joinQueueInDb,
  loadState,
  removeCustomerInDb,
  saveState,
  updateProductInDb,
  updateServiceInDb,
  uploadShopLogoToStorage,
  validateAndSanitizeQueueEntry,
} from '../js/storage.js';
import { createSandboxSupabaseClient } from '../js/supabaseClient.js';
import { renderAppStateScreen, renderRealtimeStatus } from '../js/ui.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('RNF10 (Fluxos 1, 2 e 3) — Cadastro/Login do Dono, Personalização + Upload Storage, Webhooks Stripe e Bloqueio de Fraude em Colunas de Assinatura', async () => {
  const sb = createSandboxSupabaseClient({ persistToBrowser: false });

  // Fluxo 1: Cadastro do dono, logout/login, criação/personalização da barbearia e upload de ícone
  const email = 'dono.producao@barberqueue.app';
  const password = 'Prod#Password2026';

  const signUpRes = await sb.auth.signUp({ email, password });
  assert.equal(signUpRes.error, null);
  const ownerId = signUpRes.data.user.id;

  await sb.auth.signOut();
  const signInRes = await sb.auth.signInWithPassword({ email, password });
  assert.equal(signInRes.error, null);
  assert.equal(signInRes.data.user.id, ownerId);

  const createdShop = await createBarbershopForOwner(sb, {
    ownerId,
    shopName: 'Barbearia Dom Pedro',
  });
  assert.equal(createdShop.slug, 'barbearia-dom-pedro');
  assert.equal(createdShop.subscription_status, 'inactive');

  // Fluxo 3: Tentativa de alteração direta das colunas sensíveis de assinatura pelo cliente (bloqueada pelo Trigger/RLS)
  for (const spoofPayload of [
    { subscription_status: 'active' },
    { stripe_customer_id: 'cus_fake_123' },
    { subscription_plan: 'yearly' },
    { current_period_end: '2099-12-31T00:00:00.000Z' },
    { owner_id: '00000000-0000-0000-0000-000000000999' },
  ]) {
    const spoofAttempt = await sb
      .from('barbershops')
      .update(spoofPayload)
      .eq('id', createdShop.id)
      .single();
    assert.ok(
      spoofAttempt.error,
      `Alteração direta de ${JSON.stringify(spoofPayload)} pelo front-end deve falhar`
    );
  }

  // Enquanto inativa, upload de logo e personalização também são bloqueados pelo RLS
  await assert.rejects(() =>
    uploadShopLogoToStorage(sb, createdShop.id, 'data:image/jpeg;base64,/9j/4AAQ')
  );

  // Fluxo 2 (parte A): Simulação de webhook Stripe `checkout.session.completed` ativando assinatura via service_role
  const activeUntil = new Date(Date.now() + 30 * 86_400_000).toISOString();
  sb._serviceRoleUpdateSubscription(createdShop.id, {
    stripe_customer_id: 'cus_live_sim_001',
    subscription_status: 'active',
    subscription_plan: 'monthly',
    current_period_end: activeUntil,
  });

  let state = await loadState(sb, { barbershopId: createdShop.id, includeTodayStats: true });
  assert.equal(isSubscriptionActive(state.shop), true);
  assert.equal(state.shop.subscriptionPlan, 'monthly');

  // Personalização da vitrine + upload do ícone circular no Storage com assinatura ativa
  state.shop.name = 'Barbearia Dom Pedro Prime';
  state.shop.slogan = 'Navalha afiada e fila ao vivo';
  state.shop.barbersCount = 2;
  state.shop.accentColor = 'copper';
  assert.equal(await saveState(state, sb), true);

  const logoPublicUrl = await uploadShopLogoToStorage(
    sb,
    createdShop.id,
    'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/'
  );
  assert.ok(logoPublicUrl);

  state = await loadState(sb, { barbershopId: createdShop.id });
  assert.equal(state.shop.name, 'Barbearia Dom Pedro Prime');
  assert.equal(state.shop.accentColor, 'copper');
  assert.equal(state.shop.logoUrl, logoPublicUrl);

  // Fluxo 2 (parte B): Simulação de webhook Stripe `customer.subscription.deleted` bloqueando operações imediatamente
  sb._serviceRoleUpdateSubscription(createdShop.id, {
    subscription_status: 'canceled',
    current_period_end: new Date().toISOString(),
  });

  const canceledState = await loadState(sb, { barbershopId: createdShop.id });
  assert.equal(isSubscriptionActive(canceledState.shop), false);
  assert.equal(
    canPerform(ROLES.OWNER, ACTIONS.MANAGE_SERVICES, {
      isOpen: true,
      subscriptionActive: isSubscriptionActive(canceledState.shop),
    }),
    false
  );
  await assert.rejects(() =>
    createServiceInDb(sb, createdShop.id, {
      name: 'Corte Bloqueado',
      category: 'Cabelo',
      price: 60,
      durationMin: 30,
      description: '',
    })
  );
  await assert.rejects(() =>
    joinQueueInDb(sb, {
      barbershopId: createdShop.id,
      customerName: 'Cliente Pós Cancelamento',
      serviceId: canceledState.services[0].id,
      notes: '',
    })
  );
});

test('RNF10 (Fluxos 4, 5 e 6) — Entrada Anônima + Realtime + M/D/k, Fechamento da Fila e Isolamento RLS entre Visitantes/Outros Donos', async () => {
  const sb = createSandboxSupabaseClient({ persistToBrowser: false });

  // Dono A cria e ativa a Barbearia A (2 cadeiras: k = 2)
  const ownerASign = await sb.auth.signUp({
    email: 'dono.a@barberqueue.app',
    password: 'OwnerA#Password1',
  });
  const ownerA = ownerASign.data.user;
  const shopA = await createBarbershopForOwner(sb, {
    ownerId: ownerA.id,
    shopName: 'Barbearia Alfa',
  });
  sb._serviceRoleUpdateSubscription(shopA.id, {
    stripe_customer_id: 'cus_alfa_001',
    subscription_status: 'active',
    subscription_plan: 'yearly',
    current_period_end: new Date(Date.now() + 365 * 86_400_000).toISOString(),
  });

  const initialOwnerState = await loadState(sb, { barbershopId: shopA.id });
  const service35Min = initialOwnerState.services[0]; // 35 min
  const service25Min = initialOwnerState.services[1]; // 25 min

  // Assina canal Realtime antes da sessão anônima entrar na fila
  const realtimeChanges = [];
  const realtimeStatuses = [];
  const unsubscribe = subscribeToBarbershopRealtime(sb, shopA.id, {
    onBarbershopChange: (evt) => realtimeChanges.push(evt),
    onQueueChange: (evt) => realtimeChanges.push(evt),
    onStatusChange: (st) => realtimeStatuses.push(st),
  });
  assert.ok(realtimeStatuses.includes('SUBSCRIBED'));

  // Desloga para simular visitante 100% anônimo na Página Pública
  await sb.auth.signOut();

  // Fluxo 4: 3 clientes anônimos entram na fila pública; verifica Realtime + cálculo M/D/k (k = 2 cadeiras)
  const c1 = await joinQueueInDb(sb, {
    barbershopId: shopA.id,
    customerName: 'Rafael Mendes',
    serviceId: service35Min.id,
    notes: 'Degradê médio',
  });
  const c2 = await joinQueueInDb(sb, {
    barbershopId: shopA.id,
    customerName: 'Bruno Costa',
    serviceId: service25Min.id,
    notes: 'Navalhado',
  });
  const c3 = await joinQueueInDb(sb, {
    barbershopId: shopA.id,
    customerName: 'Thiago Rocha',
    serviceId: service35Min.id,
    notes: '',
  });

  assert.equal(
    realtimeChanges.filter(
      (e) => e.table === 'shop_realtime_ticks' && e.new?.event_source === 'queue'
    ).length,
    3
  );

  const publicState = await loadState(sb, { slug: 'barbearia-alfa' });
  assert.equal(publicState.queue.length, 3);

  // Com k = 2 cadeiras livres:
  // Posição 1 (Rafael, 35m) -> espera 0 min (ocupa cadeira 1 por 35m)
  // Posição 2 (Bruno, 25m)  -> espera 0 min (ocupa cadeira 2 por 25m)
  // Posição 3 (Thiago, 35m) -> alocado na cadeira que libera primeiro (25m) -> espera 25 min
  const schedule = computeQueueSchedule(publicState.queue, publicState.shop.barbersCount, Date.now());
  assert.equal(schedule.waiting[0].customerName, 'Rafael Mendes');
  assert.equal(schedule.waiting[0].estimatedWaitMin, 0);
  assert.equal(schedule.waiting[1].customerName, 'Bruno Costa');
  assert.equal(schedule.waiting[1].estimatedWaitMin, 0);
  assert.equal(schedule.waiting[2].customerName, 'Thiago Rocha');
  assert.equal(schedule.waiting[2].estimatedWaitMin, 25);
  assert.equal(schedule.nextClientWaitMin, 35); // min(35, 25+35=60) = 35 min

  // Fluxo 6 (parte A — visitante não autenticado): tentativas de editar cortes, produtos ou remover clientes falham no RLS
  await assert.rejects(() =>
    updateServiceInDb(sb, service35Min.id, {
      name: 'Corte Hackeado',
      category: 'Cabelo',
      price: 1,
      durationMin: 10,
      description: '',
    })
  );
  await assert.rejects(() => deleteServiceInDb(sb, service35Min.id));
  await assert.rejects(() =>
    updateProductInDb(sb, publicState.products[0].id, {
      name: 'Produto Hackeado',
      category: 'Barba',
      price: 1,
      availability: 'in_stock',
      description: '',
    })
  );
  await assert.rejects(() => deleteProductInDb(sb, publicState.products[0].id));
  await assert.rejects(() => removeCustomerInDb(sb, c1.id));
  await assert.rejects(() => callCustomerInDb(sb, c2.id));

  // Fluxo 6 (parte B — OUTRO dono autenticado com sua própria barbearia ativa): não pode tocar nos dados da Barbearia Alfa
  const ownerBSign = await sb.auth.signUp({
    email: 'dono.b@barberqueue.app',
    password: 'OwnerB#Password1',
  });
  const ownerB = ownerBSign.data.user;
  const shopB = await createBarbershopForOwner(sb, {
    ownerId: ownerB.id,
    shopName: 'Barbearia Beta',
  });
  sb._serviceRoleUpdateSubscription(shopB.id, {
    stripe_customer_id: 'cus_beta_002',
    subscription_status: 'active',
    subscription_plan: 'monthly',
    current_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  });

  await assert.rejects(() =>
    updateServiceInDb(sb, service35Min.id, {
      name: 'Invasão Cruzada',
      category: 'Cabelo',
      price: 5,
      durationMin: 15,
      description: '',
    })
  );
  await assert.rejects(() =>
    createProductInDb(sb, shopA.id, {
      name: 'Produto Invasor',
      category: 'Barba',
      price: 10,
      availability: 'in_stock',
      description: '',
    })
  );
  await assert.rejects(() => removeCustomerInDb(sb, c3.id));

  // Fluxo 5: Dono A faz login e fecha a fila; novas inserções públicas são bloqueadas na UI/RBAC e no banco via RLS
  await sb.auth.signInWithPassword({
    email: 'dono.a@barberqueue.app',
    password: 'OwnerA#Password1',
  });
  const ownerAState = await loadState(sb, { barbershopId: shopA.id });
  ownerAState.shop.isOpen = false;
  assert.equal(await saveState(ownerAState, sb), true);

  await sb.auth.signOut();

  const closedPublicState = await loadState(sb, { slug: 'barbearia-alfa' });
  assert.equal(closedPublicState.shop.isOpen, false);
  assert.equal(
    canPerform(ROLES.CLIENT, ACTIONS.JOIN_QUEUE, {
      isOpen: closedPublicState.shop.isOpen,
      subscriptionActive: isSubscriptionActive(closedPublicState.shop),
    }),
    false
  );
  assert.throws(() =>
    assertPermission(ROLES.CLIENT, ACTIONS.JOIN_QUEUE, {
      isOpen: closedPublicState.shop.isOpen,
      subscriptionActive: isSubscriptionActive(closedPublicState.shop),
    })
  );
  await assert.rejects(() =>
    joinQueueInDb(sb, {
      barbershopId: shopA.id,
      customerName: 'Cliente Fila Fechada',
      serviceId: service35Min.id,
      notes: '',
    })
  );

  unsubscribe();
});

test('RF14 — Proteção Anti-Spam: sanitização, limites 2..48 / 80, duplicidade ativa e rate limit contra flood', async () => {
  // Sanitização de caracteres de controle, tags HTML e espaços duplicados
  const cleaned = validateAndSanitizeQueueEntry({
    customerName: '   João\t\n  <script>Pedro   ',
    notes: '  Degradê \r\n <b>navalhado</b>   baixo ',
  });
  assert.equal(cleaned.clientName, 'João script Pedro');
  assert.equal(cleaned.note, 'Degradê b navalhado /b baixo');

  // Rejeição de client_name < 2 ou > 48 e note > 80
  assert.throws(() => validateAndSanitizeQueueEntry({ customerName: 'A', notes: '' }));
  assert.throws(() => validateAndSanitizeQueueEntry({ customerName: '<>', notes: '' }));
  assert.throws(() => validateAndSanitizeQueueEntry({ customerName: 'M'.repeat(49), notes: '' }));
  assert.throws(() =>
    validateAndSanitizeQueueEntry({ customerName: 'Marcos', notes: 'N'.repeat(81) })
  );

  // Validação no banco/sandbox: duplicidade ativa e rajada (burst flood > 5 em 15s)
  const sb = createSandboxSupabaseClient({ persistToBrowser: false });
  const publicShop = await loadState(sb, { slug: 'barbearia-navalha-brasa' });
  const serviceId = publicShop.services[0].id;

  // Tentativa de bypass direto via sb.from('queue_entries').insert com nome de 1 caractere falha no servidor
  const directShort = await sb
    .from('queue_entries')
    .insert({
      barbershop_id: publicShop.shop.id,
      client_name: 'X',
      service_id: serviceId,
      note: '',
    })
    .single();
  assert.ok(directShort.error);

  await joinQueueInDb(sb, {
    barbershopId: publicShop.shop.id,
    customerName: 'Carlos Eduardo',
    serviceId,
    notes: 'Observação válida',
  });

  // Duplicidade abusiva (mesmo nome case-insensitive já ativo na fila)
  await assert.rejects(
    () =>
      joinQueueInDb(sb, {
        barbershopId: publicShop.shop.id,
        customerName: 'carlos eduardo',
        serviceId,
        notes: '',
      }),
    /fila ativa/i
  );

  // Preenche até atingir o limite de 5 entradas na janela de 15 segundos
  for (let i = 2; i <= 5; i += 1) {
    await joinQueueInDb(sb, {
      barbershopId: publicShop.shop.id,
      customerName: `Visitante Único ${i}`,
      serviceId,
      notes: '',
    });
  }

  // 6ª inserção em rajada (< 15s) deve ser bloqueada pelo rate limit anti-flood
  await assert.rejects(
    () =>
      joinQueueInDb(sb, {
        barbershopId: publicShop.shop.id,
        customerName: 'Visitante Flood 6',
        serviceId,
        notes: '',
      }),
    /Muitas entradas seguidas/i
  );
});

test('RF15 — Estados de Erro (404, Assinatura Inativa Neutra) e Indicador de Queda/Reconexão Realtime', () => {
  // Stub mínimo de DOM para validar renderAppStateScreen e renderRealtimeStatus sem expor dados sensíveis
  const elements = {
    'app-state-screen': {
      innerHTML: '',
      className: 'hidden',
      classList: {
        set: new Set(['hidden']),
        add(c) {
          this.set.add(c);
        },
        remove(c) {
          this.set.delete(c);
        },
      },
    },
    'app-main-shell': {
      innerHTML: '',
      className: '',
      classList: {
        set: new Set(),
        add(c) {
          this.set.add(c);
        },
        remove(c) {
          this.set.delete(c);
        },
      },
    },
    'realtime-status-pill': {
      innerHTML: '',
      className: 'hidden',
    },
  };

  const prevDoc = globalThis.document;
  globalThis.document = {
    getElementById: (id) => elements[id] || null,
    querySelectorAll: () => [],
  };

  try {
    // 1. Slug inexistente -> 404 amigável "Barbearia não encontrada"
    renderAppStateScreen({ mode: 'not_found', slug: 'barbearia-fantasma' });
    assert.match(elements['app-state-screen'].innerHTML, /404/);
    assert.match(elements['app-state-screen'].innerHTML, /Barbearia não encontrada/);
    assert.match(elements['app-state-screen'].innerHTML, /barbearia-fantasma/);
    assert.equal(elements['app-main-shell'].classList.set.has('hidden'), true);

    // 2. Assinatura inativa/cancelada na Página Pública -> tela neutra SEM expor cobrança/Stripe/dívida do dono
    renderAppStateScreen({ mode: 'unavailable', shopName: 'Barbearia Central' });
    const unavailableHtml = elements['app-state-screen'].innerHTML;
    assert.match(unavailableHtml, /Página indisponível no momento/);
    assert.doesNotMatch(unavailableHtml, /Stripe|assinatura|fatura|pagamento|cobrança|inadimpl/i);

    // 3. Queda temporária de internet / Realtime -> aviso discreto e retorno ao estado "Ao vivo"
    renderRealtimeStatus('RECONNECTING', { isOnline: true });
    assert.match(elements['realtime-status-pill'].innerHTML, /Reconectando/);

    renderRealtimeStatus('SUBSCRIBED', { isOnline: false });
    assert.match(elements['realtime-status-pill'].innerHTML, /Sem conexão/);

    renderRealtimeStatus('SUBSCRIBED', { isOnline: true });
    assert.match(elements['realtime-status-pill'].innerHTML, /Ao vivo/);
  } finally {
    globalThis.document = prevDoc;
  }

  // Simulação de transição de status no canal Realtime do cliente
  const sb = createSandboxSupabaseClient({ persistToBrowser: false });
  const observedStatuses = [];
  const unsub = subscribeToBarbershopRealtime(sb, 'shop-demo-0001', {
    onStatusChange: (st) => observedStatuses.push(st),
  });
  sb._simulateRealtimeStatus('RECONNECTING');
  sb._simulateRealtimeStatus('SUBSCRIBED');
  assert.deepEqual(observedStatuses, ['SUBSCRIBED', 'RECONNECTING', 'SUBSCRIBED']);
  unsub();
});

test('RF16, RNF11 e RNF12 — Auditoria de Produção: firebase.json, SITE_URL, CORS Restrito, Logs Seguros, .gitignore e DEPLOY_CHECKLIST.md', () => {
  // 1. firebase.json: rewrite /b/** -> /index.html + security headers obrigatórios
  const firebaseCfg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'firebase.json'), 'utf8')
  );
  assert.ok(firebaseCfg.hosting, 'firebase.json deve conter configuração hosting');
  assert.ok(
    firebaseCfg.hosting.rewrites?.some(
      (r) => r.source === '/b/**' && r.destination === '/index.html'
    ),
    'firebase.json deve conter rewrite de /b/** para /index.html'
  );

  const allHeaders = (firebaseCfg.hosting.headers || []).flatMap((h) => h.headers || []);
  const headerMap = new Map(allHeaders.map((h) => [h.key.toLowerCase(), h.value]));
  assert.equal(headerMap.get('x-content-type-options'), 'nosniff');
  assert.equal(headerMap.get('x-frame-options'), 'DENY');
  assert.equal(firebaseCfg.hosting.public, 'dist');
  assert.ok(headerMap.get('content-security-policy'), 'CSP deve estar definida');
  assert.ok(headerMap.get('strict-transport-security'), 'HSTS deve estar definido');
  assert.ok(headerMap.get('permissions-policy'), 'Permissions-Policy deve estar definida');

  // Assets relativos na raiz (GitHub Pages/Live Server) SEM <script> inline de <base href> (V-02 / V-08)
  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.match(indexHtml, /href="\.\/css\/tailwind\.css"/);
  assert.match(indexHtml, /href="\.\/css\/styles\.css"/);
  assert.match(indexHtml, /src="\.\/js\/app\.js"/);
  assert.doesNotMatch(indexHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(indexHtml, /createElement\(['"]base['"]\)/i);

  // 2. Centralização de SITE_URL (localhost e produção via variável)
  const prevSiteUrl = process.env.SITE_URL;
  try {
    process.env.SITE_URL = 'https://barberqueue-prod.web.app/';
    assert.equal(resolveSiteUrl(), 'https://barberqueue-prod.web.app');
    assert.equal(
      resolveSiteUrl('/b/navalha-brasa'),
      'https://barberqueue-prod.web.app/b/navalha-brasa'
    );
  } finally {
    if (prevSiteUrl === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = prevSiteUrl;
  }

  // 3. CORS restrito (sem Access-Control-Allow-Origin: '*') e logs estruturados com redação de segredos
  const corsSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'supabase/functions/_shared/cors.ts'),
    'utf8'
  );
  assert.doesNotMatch(
    corsSrc,
    /'Access-Control-Allow-Origin'\s*:\s*[^,\n]*'\*'/,
    'CORS não pode usar wildcard * em produção'
  );
  assert.match(corsSrc, /SITE_URL/);
  assert.match(corsSrc, /sanitizeLogMessage/);
  assert.match(corsSrc, /REDACTED_STRIPE_KEY/);
  assert.match(corsSrc, /REDACTED_JWT/);

  const webhookSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'supabase/functions/stripe-webhook/index.ts'),
    'utf8'
  );
  assert.match(webhookSrc, /stripeEventId:\s*event\.id/);
  assert.match(webhookSrc, /stripeEventType:\s*event\.type/);

  // 4. .gitignore protege .env e DEPLOY_CHECKLIST.md documenta Supabase, Firebase e Stripe Live Mode
  const gitignore = fs.readFileSync(path.join(ROOT_DIR, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\.env$/m);
  assert.match(gitignore, /^\.env\.\*$/m);

  const checklist = fs.readFileSync(path.join(ROOT_DIR, 'DEPLOY_CHECKLIST.md'), 'utf8');
  assert.match(checklist, /supabase db push/);
  assert.match(checklist, /firebase(?:-tools)? deploy --only hosting/);
  assert.match(checklist, /Live Mode/);
  assert.match(checklist, /STRIPE_WEBHOOK_SECRET/);
});
