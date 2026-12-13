import Stripe from 'npm:stripe@^16.12.0';
import { createClient } from 'npm:@supabase/supabase-js@^2.46.1';
import {
  handleCorsPreflightOrReject,
  jsonResponse,
  logEdgeEvent,
  resolveSafeReturnUrl,
  sanitizeLogMessage,
} from '../_shared/cors.ts';

const FN_NAME = 'create-portal-session' as const;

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

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);
    const { data: shop, error: shopError } = await supabaseAdmin
      .from('barbershops')
      .select('id, stripe_customer_id')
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

    if (!shop.stripe_customer_id) {
      logEdgeEvent('warn', {
        fn: FN_NAME,
        status: 400,
        barbershopId: shop.id,
        message: 'Tentativa de abrir portal sem stripe_customer_id vinculado.',
      });
      return jsonResponse(
        { error: 'Nenhuma assinatura vinculada ainda. Assine um plano primeiro.' },
        400,
        req
      );
    }

    const payload = await req.json().catch(() => ({}));
    const returnUrl = resolveSafeReturnUrl(payload?.returnUrl, req.headers.get('origin'));

    const stripe = new Stripe(stripeSecretKey, {
      apiVersion: '2024-06-20',
    });

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: shop.stripe_customer_id,
      return_url: returnUrl,
    });

    logEdgeEvent('info', {
      fn: FN_NAME,
      status: 200,
      barbershopId: shop.id,
      message: 'Sessão do Stripe Customer Portal criada com sucesso.',
    });

    return jsonResponse({ url: portalSession.url }, 200, req);
  } catch (err) {
    const safeMsg = sanitizeLogMessage(
      err instanceof Error ? err.message : 'Falha ao abrir Customer Portal.'
    );
    logEdgeEvent('error', {
      fn: FN_NAME,
      status: 500,
      message: safeMsg,
    });
    return jsonResponse(
      { error: 'Não foi possível abrir o portal de assinatura no momento. Tente novamente.' },
      500,
      req
    );
  }
});
