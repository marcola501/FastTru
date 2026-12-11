import { resolveSiteUrl } from './config.js';

/**
 * Billing status evaluation and Stripe Edge Functions client (RF13 / RF16).
 */

export function isSubscriptionActive(shop, now = Date.now()) {
  if (!shop || typeof shop !== 'object') return false;

  const status = String(shop.subscriptionStatus ?? shop.subscription_status ?? 'inactive')
    .trim()
    .toLowerCase();

  if (status !== 'active' && status !== 'trialing') {
    return false;
  }

  const rawEnd = shop.currentPeriodEnd ?? shop.current_period_end ?? null;
  if (!rawEnd) {
    return true;
  }

  const endMs = typeof rawEnd === 'number' ? rawEnd : Date.parse(String(rawEnd));
  if (!Number.isFinite(endMs)) {
    return false;
  }

  return endMs > now;
}

export function getSubscriptionDisplay(shop, now = Date.now()) {
  const status = String(shop?.subscriptionStatus ?? shop?.subscription_status ?? 'inactive')
    .trim()
    .toLowerCase();
  const plan = shop?.subscriptionPlan ?? shop?.subscription_plan ?? null;
  const rawEnd = shop?.currentPeriodEnd ?? shop?.current_period_end ?? null;
  const active = isSubscriptionActive(shop, now);

  let statusLabel = 'Assinatura Inativa';
  let badgeTone = 'rose';

  if (active && status === 'trialing') {
    statusLabel = 'Período de Teste Ativo';
    badgeTone = 'emerald';
  } else if (active) {
    statusLabel = 'Assinatura Ativa';
    badgeTone = 'emerald';
  } else if (status === 'past_due') {
    statusLabel = 'Pagamento Pendente';
    badgeTone = 'amber';
  } else if (status === 'canceled') {
    statusLabel = 'Assinatura Cancelada';
    badgeTone = 'rose';
  }

  let planLabel = 'Nenhum plano ativo';
  if (plan === 'yearly') {
    planLabel = 'Plano Anual';
  } else if (plan === 'monthly') {
    planLabel = 'Plano Mensal';
  }

  let periodEndFormatted = null;
  if (rawEnd) {
    const endMs = typeof rawEnd === 'number' ? rawEnd : Date.parse(String(rawEnd));
    if (Number.isFinite(endMs)) {
      periodEndFormatted = new Date(endMs).toLocaleDateString('pt-BR', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      });
    }
  }

  return {
    active,
    status,
    statusLabel,
    badgeTone,
    plan,
    planLabel,
    periodEndFormatted,
    hasStripeCustomer: Boolean(shop?.stripeCustomerId || shop?.stripe_customer_id),
  };
}

function getDefaultBillingReturnUrl() {
  if (typeof window !== 'undefined' && window.location?.pathname) {
    return resolveSiteUrl(window.location.pathname + window.location.search);
  }
  return resolveSiteUrl('/');
}

export async function startStripeCheckout(supabase, { plan = 'monthly', returnUrl } = {}) {
  if (!supabase?.functions?.invoke) {
    throw new Error('Cliente Supabase não inicializado para iniciar checkout.');
  }

  const normalizedPlan = plan === 'yearly' ? 'yearly' : 'monthly';
  const fallbackReturnUrl = returnUrl || getDefaultBillingReturnUrl();

  const { data, error } = await supabase.functions.invoke('create-checkout-session', {
    body: {
      plan: normalizedPlan,
      returnUrl: fallbackReturnUrl,
    },
  });

  if (error) {
    throw new Error(error.message || 'Erro ao criar sessão do Stripe Checkout.');
  }

  if (!data?.url) {
    throw new Error(data?.error || 'URL de pagamento não retornada pela Edge Function.');
  }

  return data;
}

export async function openStripeCustomerPortal(supabase, { returnUrl } = {}) {
  if (!supabase?.functions?.invoke) {
    throw new Error('Cliente Supabase não inicializado para abrir o portal de assinatura.');
  }

  const fallbackReturnUrl = returnUrl || getDefaultBillingReturnUrl();

  const { data, error } = await supabase.functions.invoke('create-portal-session', {
    body: {
      returnUrl: fallbackReturnUrl,
    },
  });

  if (error) {
    throw new Error(error.message || 'Erro ao abrir o Stripe Customer Portal.');
  }

  if (!data?.url) {
    throw new Error(data?.error || 'URL do portal não retornada pela Edge Function.');
  }

  return data;
}
