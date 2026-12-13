import Stripe from 'npm:stripe@^16.12.0';
import { createClient } from 'npm:@supabase/supabase-js@^2.46.1';
import {
  handleCorsPreflightOrReject,
  jsonResponse,
  logEdgeEvent,
  resolveSafeReturnUrl,
  sanitizeLogMessage,
} from '../_shared/cors.ts';

const FN_NAME = 'create-checkout-session' as const;

function isDbSubscriptionActive(
  status: string | null | undefined,
  periodEnd: string | null | undefined
): boolean {
  const normalized = String(status || 'inactive').toLowerCase();
  if (normalized !== 'active' && normalized !== 'trialing') {
    return false;
  }
  if (!periodEnd) return true;
  const endMs = Date.parse(periodEnd);
  return Number.isFinite(endMs) && endMs > Date.now();
}

Deno.serve(async (req: Request) => {
  const corsIntercept = handleCorsPreflightOrReject(req);
  if (corsIntercept) {
    return corsIntercept;
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, req);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY');
    const monthlyPriceId = Deno.env.get('STRIPE_PRICE_ID_MONTHLY');
    const yearlyPriceId = Deno.env.get('STRIPE_PRICE_ID_YEARLY');

    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey || !stripeSecretKey) {
      logEdgeEvent('error', {
        fn: FN_NAME,
        status: 500,
        message: 'Variáveis obrigatórias do servidor ausentes nos Secrets.',
      });
      return jsonResponse({ error: 'Configuração interna do servidor indisponível.' }, 500, req);
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      logEdgeEvent('warn', {
        fn: FN_NAME,
        status: 401,
        message: 'Cabeçalho Authorization ausente.',
      });
      return jsonResponse({ error: 'Autenticação obrigatória.' }, 401, req);
    }

    const supabaseUser = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const {
      data: { user },
      error: authError,
    } = await supabaseUser.auth.getUser();

    if (authError || !user) {
      logEdgeEvent('warn', {
        fn: FN_NAME,
        status: 401,
        message: 'Sessão de usuário inválida ou expirada.',
      });
      return jsonResponse({ error: 'Sessão inválida ou expirada.' }, 401, req);
    }

    const payload = await req.json().catch(() => null);
    if (!payload || (payload.plan !== 'monthly' && payload.plan !== 'yearly')) {
      return jsonResponse({ error: 'Plano inválido. Escolha "monthly" ou "yearly".' }, 400, req);
    }

    const plan: 'monthly' | 'yearly' = payload.plan;
    const priceId = plan === 'yearly' ? yearlyPriceId : monthlyPriceId;

    if (!priceId) {
      const missingKey = plan === 'yearly' ? 'STRIPE_PRICE_ID_YEARLY' : 'STRIPE_PRICE_ID_MONTHLY';
      logEdgeEvent('error', {
        fn: FN_NAME,
        status: 500,
        message: `${missingKey} não configurado nos Secrets.`,
      });
      return jsonResponse({ error: 'Plano temporariamente indisponível no servidor.' }, 500, req);
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);
    const { data: shop, error: shopError } = await supabaseAdmin
      .from('barbershops')
      .select(
        'id, owner_id, name, slug, stripe_customer_id, stripe_subscription_id, subscription_status, current_period_end'
      )
      .eq('owner_id', user.id)
      .single();

    if (shopError || !shop) {
      logEdgeEvent('warn', {
        fn: FN_NAME,
        status: 404,
        message: 'Barbearia não encontrada para o proprietário autenticado.',
      });
      return jsonResponse({ error: 'Barbearia não encontrada para este proprietário.' }, 404, req);
    }

    // V-05: Block duplicate subscription creation when already active in DB
    if (isDbSubscriptionActive(shop.subscription_status, shop.current_period_end)) {
      return jsonResponse(
        {
          error:
            'Sua barbearia já possui uma assinatura ativa. Use o Stripe Customer Portal para gerenciar ou trocar de plano.',
        },
        409,
        req
      );
    }

    const stripe = new Stripe(stripeSecretKey, {
      apiVersion: '2024-06-20',
    });

    let customerId = shop.stripe_customer_id as string | null;
    if (!customerId) {
      const customer = await stripe.customers.create(
        {
          email: user.email,
          name: shop.name,
          metadata: {
            barbershop_id: shop.id,
            owner_id: user.id,
            slug: shop.slug,
          },
        },
        {
          idempotencyKey: `customer-${shop.id}`,
        }
      );
      customerId = customer.id;

      const { error: updateCustomerError } = await supabaseAdmin
        .from('barbershops')
        .update({ stripe_customer_id: customerId })
        .eq('id', shop.id);

      if (updateCustomerError) {
        throw updateCustomerError;
      }
    } else {
      // V-05: Confirm on Stripe API that no active/trialing subscription already exists
      const [activeSubs, trialingSubs] = await Promise.all([
        stripe.subscriptions.list({ customer: customerId, status: 'active', limit: 1 }),
        stripe.subscriptions.list({ customer: customerId, status: 'trialing', limit: 1 }),
      ]);
      if (activeSubs.data.length > 0 || trialingSubs.data.length > 0) {
        return jsonResponse(
          {
            error:
              'Já existe uma assinatura ativa vinculada à sua conta no Stripe. Abra o Stripe Customer Portal para alterar o plano.',
          },
          409,
          req
        );
      }
    }

    const baseReturnUrl = resolveSafeReturnUrl(payload?.returnUrl, req.headers.get('origin'));
    const successUrl = new URL(baseReturnUrl);
    successUrl.searchParams.set('checkout', 'success');

    const cancelUrl = new URL(baseReturnUrl);
    cancelUrl.searchParams.set('checkout', 'canceled');

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      allow_promotion_codes: true,
      success_url: successUrl.toString(),
      cancel_url: cancelUrl.toString(),
      client_reference_id: shop.id,
      metadata: {
        barbershop_id: shop.id,
        owner_id: user.id,
        plan,
      },
      subscription_data: {
        metadata: {
          barbershop_id: shop.id,
          owner_id: user.id,
          plan,
        },
      },
    });

    logEdgeEvent('info', {
      fn: FN_NAME,
      status: 200,
      barbershopId: shop.id,
      message: `Sessão de checkout (${plan}) criada com sucesso.`,
    });

    return jsonResponse({ url: session.url, sessionId: session.id }, 200, req);
  } catch (err) {
    const safeMsg = sanitizeLogMessage(
      err instanceof Error ? err.message : 'Falha ao criar sessão de checkout.'
    );
    logEdgeEvent('error', {
      fn: FN_NAME,
      status: 500,
      message: safeMsg,
    });
    return jsonResponse(
      { error: 'Não foi possível iniciar o checkout no momento. Tente novamente em instantes.' },
      500,
      req
    );
  }
});
