import Stripe from 'npm:stripe@^16.12.0';
import { createClient } from 'npm:@supabase/supabase-js@^2.46.1';
import { jsonResponse } from '../_shared/cors.ts';

const cryptoProvider = Stripe.createSubtleCryptoProvider();

function resolvePlanFromSubscription(
  sub: Stripe.Subscription,
  monthlyPriceId?: string,
  yearlyPriceId?: string,
  fallbackPlan?: string | null
): 'monthly' | 'yearly' | null {
  const firstPriceId = sub.items?.data?.[0]?.price?.id;
  if (yearlyPriceId && firstPriceId === yearlyPriceId) return 'yearly';
  if (monthlyPriceId && firstPriceId === monthlyPriceId) return 'monthly';

  const metaPlan = sub.metadata?.plan || fallbackPlan;
  if (metaPlan === 'yearly' || metaPlan === 'monthly') return metaPlan;

  const interval = sub.items?.data?.[0]?.price?.recurring?.interval;
  if (interval === 'year') return 'yearly';
  if (interval === 'month') return 'monthly';
  return null;
}

function unixToIso(seconds?: number | null): string | null {
  if (!seconds || !Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000).toISOString();
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const signature = req.headers.get('stripe-signature');
  if (!signature) {
    return jsonResponse({ error: 'Cabeçalho stripe-signature ausente.' }, 400);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY');
  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET');
  const monthlyPriceId = Deno.env.get('STRIPE_PRICE_ID_MONTHLY');
  const yearlyPriceId = Deno.env.get('STRIPE_PRICE_ID_YEARLY');

  if (!supabaseUrl || !supabaseServiceRoleKey || !stripeSecretKey || !webhookSecret) {
    return jsonResponse({ error: 'Configuração de secrets do Webhook incompleta.' }, 500);
  }

  const stripe = new Stripe(stripeSecretKey, {
    apiVersion: '2024-06-20',
  });

  // Read raw body text BEFORE any JSON parsing so HMAC signature verification succeeds (RNF08)
  const rawBody = await req.text();

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      rawBody,
      signature,
      webhookSecret,
      undefined,
      cryptoProvider
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Assinatura de webhook inválida.';
    return jsonResponse({ error: `Webhook signature verification failed: ${msg}` }, 400);
  }

  const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        const barbershopId = session.metadata?.barbershop_id || session.client_reference_id;
        const customerId =
          typeof session.customer === 'string' ? session.customer : session.customer?.id || null;
        const subscriptionId =
          typeof session.subscription === 'string'
            ? session.subscription
            : session.subscription?.id || null;

        let subscriptionStatus = 'active';
        let subscriptionPlan: 'monthly' | 'yearly' | null =
          session.metadata?.plan === 'yearly' ? 'yearly' : 'monthly';
        let currentPeriodEnd: string | null = null;

        if (subscriptionId) {
          const subscription = await stripe.subscriptions.retrieve(subscriptionId);
          subscriptionStatus = subscription.status;
          subscriptionPlan = resolvePlanFromSubscription(
            subscription,
            monthlyPriceId,
            yearlyPriceId,
            session.metadata?.plan
          );
          currentPeriodEnd = unixToIso(subscription.current_period_end);
        }

        const updatePayload: Record<string, unknown> = {
          subscription_status: subscriptionStatus,
          subscription_plan: subscriptionPlan,
          current_period_end: currentPeriodEnd,
        };
        if (customerId) {
          updatePayload.stripe_customer_id = customerId;
        }

        if (barbershopId) {
          await supabaseAdmin.from('barbershops').update(updatePayload).eq('id', barbershopId);
        } else if (customerId) {
          await supabaseAdmin
            .from('barbershops')
            .update(updatePayload)
            .eq('stripe_customer_id', customerId);
        }
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        const barbershopId = subscription.metadata?.barbershop_id;
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer?.id || null;

        const updatePayload: Record<string, unknown> = {
          subscription_status: subscription.status,
          subscription_plan: resolvePlanFromSubscription(
            subscription,
            monthlyPriceId,
            yearlyPriceId
          ),
          current_period_end: unixToIso(subscription.current_period_end),
        };
        if (customerId) {
          updatePayload.stripe_customer_id = customerId;
        }

        if (barbershopId) {
          await supabaseAdmin.from('barbershops').update(updatePayload).eq('id', barbershopId);
        } else if (customerId) {
          await supabaseAdmin
            .from('barbershops')
            .update(updatePayload)
            .eq('stripe_customer_id', customerId);
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        const barbershopId = subscription.metadata?.barbershop_id;
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer?.id || null;

        const updatePayload = {
          subscription_status: 'canceled',
          current_period_end:
            unixToIso(subscription.current_period_end) || new Date().toISOString(),
        };

        if (barbershopId) {
          await supabaseAdmin.from('barbershops').update(updatePayload).eq('id', barbershopId);
        } else if (customerId) {
          await supabaseAdmin
            .from('barbershops')
            .update(updatePayload)
            .eq('stripe_customer_id', customerId);
        }
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        const customerId =
          typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id || null;

        if (customerId) {
          await supabaseAdmin
            .from('barbershops')
            .update({ subscription_status: 'past_due' })
            .eq('stripe_customer_id', customerId);
        }
        break;
      }

      default:
        break;
    }

    return jsonResponse({ received: true, type: event.type });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro interno ao processar webhook.';
    return jsonResponse({ error: message }, 500);
  }
});
