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
      return jsonResponse({ error: 'Variáveis de ambiente do servidor incompletas.' }, 500, req);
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

    const payload = await req.json().catch(() => ({}));
    const plan = payload?.plan === 'yearly' ? 'yearly' : 'monthly';
    const priceId = plan === 'yearly' ? yearlyPriceId : monthlyPriceId;

    if (!priceId) {
      const missingKey = plan === 'yearly' ? 'STRIPE_PRICE_ID_YEARLY' : 'STRIPE_PRICE_ID_MONTHLY';
      logEdgeEvent('error', {
        fn: FN_NAME,
        status: 500,
        message: `${missingKey} não configurado nos Secrets.`,
      });
      return jsonResponse(
        { error: `${missingKey} não configurado nos Secrets do Supabase.` },
        500,
        req
      );
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);
    const { data: shop, error: shopError } = await supabaseAdmin
      .from('barbershops')
      .select('id, owner_id, name, slug, stripe_customer_id')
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

    const stripe = new Stripe(stripeSecretKey, {
      apiVersion: '2024-06-20',
    });

    let customerId = shop.stripe_customer_id as string | null;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: shop.name,
        metadata: {
          barbershop_id: shop.id,
          owner_id: user.id,
          slug: shop.slug,
        },
      });
      customerId = customer.id;

      await supabaseAdmin
        .from('barbershops')
        .update({ stripe_customer_id: customerId })
        .eq('id', shop.id);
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
    return jsonResponse({ error: safeMsg }, 500, req);
  }
});
