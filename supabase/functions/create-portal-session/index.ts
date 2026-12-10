import Stripe from 'npm:stripe@^16.12.0';
import { createClient } from 'npm:@supabase/supabase-js@^2.46.1';
import { corsHeaders, jsonResponse, resolveSafeReturnUrl } from '../_shared/cors.ts';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY');

    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey || !stripeSecretKey) {
      return jsonResponse({ error: 'Variáveis de ambiente do servidor incompletas.' }, 500);
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return jsonResponse({ error: 'Autenticação obrigatória.' }, 401);
    }

    const supabaseUser = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const {
      data: { user },
      error: authError,
    } = await supabaseUser.auth.getUser();

    if (authError || !user) {
      return jsonResponse({ error: 'Sessão inválida ou expirada.' }, 401);
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);
    const { data: shop, error: shopError } = await supabaseAdmin
      .from('barbershops')
      .select('id, stripe_customer_id')
      .eq('owner_id', user.id)
      .single();

    if (shopError || !shop) {
      return jsonResponse({ error: 'Barbearia não encontrada para este proprietário.' }, 404);
    }

    if (!shop.stripe_customer_id) {
      return jsonResponse(
        { error: 'Nenhuma assinatura vinculada ainda. Assine um plano primeiro.' },
        400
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

    return jsonResponse({ url: portalSession.url });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Falha ao abrir Customer Portal.';
    return jsonResponse({ error: message }, 500);
  }
});
