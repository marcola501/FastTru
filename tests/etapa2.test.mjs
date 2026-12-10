import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getSubscriptionDisplay,
  isSubscriptionActive,
  openStripeCustomerPortal,
  startStripeCheckout,
} from '../js/billing.js';
import { ACTIONS, ROLES, assertPermission, canPerform } from '../js/rbac.js';
import { subscribeToBarbershopRealtime } from '../js/realtime.js';
import {
  buildSafeShopUpdatePayload,
  callCustomerInDb,
  completeCustomerInDb,
  createBarbershopForOwner,
  createProductInDb,
  createServiceInDb,
  joinQueueInDb,
  loadState,
  mapRowsToAppState,
  saveState,
  uploadShopLogoToStorage,
} from '../js/storage.js';
import { createSandboxSupabaseClient } from '../js/supabaseClient.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Etapa 2 — Billing: isSubscriptionActive validates status and current_period_end', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const future = '2027-01-10T12:00:00Z';
  const past = '2026-11-10T12:00:00Z';

  assert.equal(isSubscriptionActive({ subscriptionStatus: 'active', currentPeriodEnd: future }, now), true);
  assert.equal(isSubscriptionActive({ subscription_status: 'trialing', current_period_end: future }, now), true);
  assert.equal(isSubscriptionActive({ subscriptionStatus: 'active', currentPeriodEnd: past }, now), false);
  assert.equal(isSubscriptionActive({ subscriptionStatus: 'canceled', currentPeriodEnd: future }, now), false);
  assert.equal(isSubscriptionActive({ subscriptionStatus: 'past_due', currentPeriodEnd: future }, now), false);
  assert.equal(isSubscriptionActive({ subscriptionStatus: 'inactive', currentPeriodEnd: null }, now), false);

  const disp = getSubscriptionDisplay({
    subscriptionStatus: 'active',
    subscriptionPlan: 'yearly',
    currentPeriodEnd: future,
    stripeCustomerId: 'cus_123',
  }, now);
  assert.equal(disp.active, true);
  assert.equal(disp.planLabel, 'Plano Anual');
  assert.equal(disp.hasStripeCustomer, true);
});

test('Etapa 2 — RBAC: blocks operational admin & public actions when subscription is inactive', () => {
  const adminOps = [
    ACTIONS.UPDATE_SHOP,
    ACTIONS.TOGGLE_QUEUE,
    ACTIONS.MANAGE_SERVICES,
    ACTIONS.MANAGE_PRODUCTS,
    ACTIONS.CALL_CUSTOMER,
    ACTIONS.COMPLETE_CUSTOMER,
    ACTIONS.REMOVE_CUSTOMER,
  ];

  for (const op of adminOps) {
    assert.equal(canPerform(ROLES.OWNER, op, { isOpen: true, subscriptionActive: false }), false);
    assert.throws(() => assertPermission(ROLES.OWNER, op, { isOpen: true, subscriptionActive: false }));
  }

  // Owner CAN still access MANAGE_BILLING when subscription is inactive to regularize
  assert.equal(
    canPerform(ROLES.OWNER, ACTIONS.MANAGE_BILLING, { isOpen: true, subscriptionActive: false }),
    true
  );
  assert.equal(
    canPerform(ROLES.CLIENT, ACTIONS.MANAGE_BILLING, { isOpen: true, subscriptionActive: true }),
    false
  );

  // Public client CANNOT join queue when subscription is inactive even if isOpen is true
  assert.equal(
    canPerform(ROLES.CLIENT, ACTIONS.JOIN_QUEUE, { isOpen: true, subscriptionActive: false }),
    false
  );
});

test('Etapa 2 — Storage security: buildSafeShopUpdatePayload strips all billing & owner columns', () => {
  const maliciousPatch = {
    name: 'Barbearia Segura',
    slogan: 'Slogan',
    address: 'Rua X',
    phone: '11999999999',
    hours: '09h-19h',
    barbersCount: 3,
    isOpen: true,
    accentColor: 'emerald',
    showProducts: true,
    owner_id: 'attacker-id',
    stripe_customer_id: 'cus_hacked',
    subscription_status: 'active',
    subscription_plan: 'yearly',
    current_period_end: '2099-01-01T00:00:00Z',
  };

  const payload = buildSafeShopUpdatePayload(maliciousPatch);
  assert.equal(payload.name, 'Barbearia Segura');
  assert.equal(payload.barbers_count, 3);
  assert.equal('owner_id' in payload, false);
  assert.equal('stripe_customer_id' in payload, false);
  assert.equal('subscription_status' in payload, false);
  assert.equal('subscription_plan' in payload, false);
  assert.equal('current_period_end' in payload, false);
});

test('Etapa 2 — End-to-end Auth, RLS, Billing Protection, Queue Stats, Realtime & Storage flow', async () => {
  const sb = createSandboxSupabaseClient({ persistToBrowser: false });

  // 1. Unauthenticated public read of seeded barbershop works; completed history is hidden
  const publicState = await loadState(sb, { slug: 'barbearia-navalha-brasa' });
  assert.ok(publicState);
  assert.equal(publicState.shop.name, 'Barbearia Navalha & Brasa');
  assert.equal(publicState.queue.length, 4);

  // 2. Unauthenticated user CANNOT modify barbershop (RLS blocks)
  const unauthUpdate = await sb
    .from('barbershops')
    .update({ name: 'Invadida' })
    .eq('id', publicState.shop.id)
    .single();
  assert.ok(unauthUpdate.error);

  // 3. Register a brand new Owner + Barbershop (starts with subscription_status = 'inactive')
  const signUpRes = await sb.auth.signUp({
    email: 'novo@barbeiro.com',
    password: 'strong-password-123',
  });
  assert.equal(signUpRes.error, null);
  const newOwner = signUpRes.data.user;

  const newShop = await createBarbershopForOwner(sb, {
    ownerId: newOwner.id,
    shopName: 'Barbearia Nova Era',
  });
  assert.equal(newShop.slug, 'barbearia-nova-era');
  assert.equal(newShop.subscription_status, 'inactive');

  // 4. Attempting to self-activate subscription from client fails (Trigger/RLS protection)
  const spoofBilling = await sb
    .from('barbershops')
    .update({ subscription_status: 'active' })
    .eq('id', newShop.id)
    .single();
  assert.ok(spoofBilling.error);

  // 5. Public queue join is blocked while subscription is inactive
  const newShopStateBeforeSub = await loadState(sb, { barbershopId: newShop.id });
  await assert.rejects(() =>
    joinQueueInDb(sb, {
      barbershopId: newShop.id,
      customerName: 'Cliente Bloqueado',
      serviceId: newShopStateBeforeSub.services[0].id,
      notes: '',
    })
  );

  // 6. Subscribe to Realtime channel and activate plan via Stripe Checkout Edge Function
  const realtimeEvents = [];
  const unsubscribe = subscribeToBarbershopRealtime(sb, newShop.id, {
    onBarbershopChange: (evt) => realtimeEvents.push(evt),
    onQueueChange: (evt) => realtimeEvents.push(evt),
  });

  const checkoutData = await startStripeCheckout(sb, {
    plan: 'yearly',
    returnUrl: 'http://127.0.0.1:8765/',
  });
  assert.ok(checkoutData.url.includes('checkout=success'));

  const portalData = await openStripeCustomerPortal(sb, {
    returnUrl: 'http://127.0.0.1:8765/',
  });
  assert.ok(portalData.url);

  // 7. After active subscription: CRUD services/products, upload logo, join/call/complete queue
  const createdService = await createServiceInDb(sb, newShop.id, {
    name: 'Corte Navalhado VIP',
    category: 'Cabelo',
    price: 75,
    durationMin: 40,
    description: 'Acabamento premium',
  });
  assert.equal(createdService.price, 75);

  const createdProduct = await createProductInDb(sb, newShop.id, {
    name: 'Balm Pós-Barba',
    category: 'Barba',
    price: 42,
    availability: 'low_stock',
    description: 'Refrescante',
  });
  assert.equal(createdProduct.stock, 'low_stock');

  const logoUrl = await uploadShopLogoToStorage(sb, newShop.id, 'data:image/jpeg;base64,AAAA');
  assert.ok(logoUrl);

  const joined = await joinQueueInDb(sb, {
    barbershopId: newShop.id,
    customerName: 'Pedro Cliente',
    serviceId: createdService.id,
    notes: 'Risco na sobrancelha',
  });
  await callCustomerInDb(sb, joined.id);
  await completeCustomerInDb(sb, joined.id);

  const ownerStateAfter = await loadState(sb, {
    barbershopId: newShop.id,
    includeTodayStats: true,
  });
  assert.equal(ownerStateAfter.shop.subscriptionStatus, 'active');
  assert.equal(ownerStateAfter.shop.subscriptionPlan, 'yearly');
  assert.equal(ownerStateAfter.stats.completedToday, 1);
  assert.equal(ownerStateAfter.stats.revenueToday, 75);
  assert.ok(realtimeEvents.length >= 3);

  // Save updated shop settings via saveState
  ownerStateAfter.shop.barbersCount = 4;
  assert.equal(await saveState(ownerStateAfter, sb), true);

  unsubscribe();
});

test('Etapa 2 — SQL Migration & Edge Functions security audit (RNF07 / RNF08 / RNF09)', () => {
  const sql = fs.readFileSync(
    path.join(ROOT_DIR, 'supabase/migrations/0001_barberqueue_schema.sql'),
    'utf8'
  );

  // RNF07: 100% of tables have RLS enabled
  for (const tbl of ['barbershops', 'services', 'products', 'queue_entries']) {
    assert.match(
      sql,
      new RegExp(`alter\\s+table\\s+public\\.${tbl}\\s+enable\\s+row\\s+level\\s+security`, 'i'),
      `RLS must be enabled on public.${tbl}`
    );
  }

  // RNF07: Billing integrity trigger + Storage policies + Realtime publication exist
  assert.match(sql, /enforce_barbershop_billing_integrity/i);
  assert.match(sql, /supabase_realtime\s+add\s+table\s+public\.barbershops/i);
  assert.match(sql, /supabase_realtime\s+add\s+table\s+public\.queue_entries/i);
  assert.match(sql, /'shop-logos'/);

  // RNF08: Webhook Edge Function validates cryptographic stripe-signature on raw body
  const webhookSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'supabase/functions/stripe-webhook/index.ts'),
    'utf8'
  );
  assert.match(webhookSrc, /req\.headers\.get\(['"]stripe-signature['"]\)/);
  assert.match(webhookSrc, /await\s+req\.text\(\)/);
  assert.match(webhookSrc, /constructEventAsync\(/);
  for (const evt of [
    'checkout.session.completed',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'invoice.payment_failed',
  ]) {
    assert.ok(webhookSrc.includes(evt), `Webhook must handle ${evt}`);
  }

  // RNF08 / RNF09: Front-end files contain ZERO secret keys or service_role references
  const frontendFiles = [
    'index.html',
    ...fs.readdirSync(path.join(ROOT_DIR, 'js')).map((f) => `js/${f}`),
  ];

  const forbiddenFrontendPatterns = [
    /STRIPE_SECRET_KEY\s*[:=]\s*['"][^'"]+['"]/,
    /STRIPE_WEBHOOK_SECRET/,
    /SUPABASE_SERVICE_ROLE_KEY/,
    /\bsk_test_[A-Za-z0-9]+/,
    /\bsk_live_[A-Za-z0-9]+/,
    /\bwhsec_[A-Za-z0-9]+/,
  ];

  for (const rel of frontendFiles) {
    const content = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    for (const pattern of forbiddenFrontendPatterns) {
      assert.doesNotMatch(content, pattern, `Forbidden secret pattern found in ${rel}`);
    }
  }

  // mapRowsToAppState unit check
  const mapped = mapRowsToAppState({
    shopRow: { id: 's1', name: 'Shop', subscription_status: 'active', barbers_count: 2 },
    serviceRows: [{ id: 'srv1', name: 'Corte', category: 'Cabelo', price: 50, duration_min: 30 }],
    productRows: [],
    queueRows: [],
  });
  assert.equal(mapped.shop.id, 's1');
  assert.equal(mapped.services[0].price, 50);
});
