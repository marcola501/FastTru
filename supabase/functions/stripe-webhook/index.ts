import Stripe from 'npm:stripe@^16.12.0';
import { createClient } from 'npm:@supabase/supabase-js@^2.46.1';
import { logEdgeEvent, sanitizeLogMessage, webhookJsonResponse } from '../_shared/cors.ts';

const FN_NAME = 'stripe-webhook' as const;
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

/**
 * Supports both classic Stripe API (`subscription.current_period_end`) and
 * 2025+ Basil API (`subscription.items.data[0].current_period_end`) (V-05).
 */
export function extractCurrentPeriodEnd(sub: Stripe.Subscription): string | null {
  const legacy = (sub as unknown as { current_period_end?: number }).current_period_end;
  const itemLevel = (
    sub.items?.data?.[0] as unknown as { current_period_end?: number } | undefined
  )?.current_period_end;
  return unixToIso(legacy ?? itemLevel ?? null);
}

function extractInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const rawLegacy = (invoice as unknown as { subscription?: string | { id?: string } | null })
    .subscription;
  if (typeof rawLegacy === 'string' && rawLegacy) return rawLegacy;
  if (rawLegacy && typeof rawLegacy === 'object' && typeof rawLegacy.id === 'string') {
    return rawLegacy.id;
  }

  const parentSub = (
    invoice as unknown as {
      parent?: { subscription_details?: { subscription?: string | { id?: string } | null } };
    }
  ).parent?.subscription_details?.subscription;
  if (typeof parentSub === 'string' && parentSub) return parentSub;
  if (parentSub && typeof parentSub === 'object' && typeof parentSub.id === 'string') {
    return parentSub.id;
  }
  return null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return webhookJsonResponse({ error: 'Method not allowed' }, 405);
  }

  const signature = req.headers.get('stripe-signature');
  if (!signature) {
    logEdgeEvent('warn', {
      fn: FN_NAME,
      status: 400,
      message: 'Cabeçalho stripe-signature ausente na requisição do webhook.',
    });
    return webhookJsonResponse({ error: 'Cabeçalho stripe-signature ausente.' }, 400);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY');
  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET');
  const monthlyPriceId = Deno.env.get('STRIPE_PRICE_ID_MONTHLY');
  const yearlyPriceId = Deno.env.get('STRIPE_PRICE_ID_YEARLY');

  if (!supabaseUrl || !supabaseServiceRoleKey || !stripeSecretKey || !webhookSecret) {
    logEdgeEvent('error', {
      fn: FN_NAME,
      status: 500,
      message: 'Configuração de secrets do Webhook incompleta no servidor.',
    });
    return webhookJsonResponse({ error: 'Configuração interna do servidor indisponível.' }, 500);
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
    const safeMsg = sanitizeLogMessage(
      err instanceof Error ? err.message : 'Assinatura de webhook inválida.'
    );
    logEdgeEvent('warn', {
      fn: FN_NAME,
      status: 400,
      message: `Falha na verificação HMAC do webhook: ${safeMsg}`,
    });
    return webhookJsonResponse({ error: 'Assinatura de webhook inválida.' }, 400);
  }

  const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

  // V-05: Idempotent event lock in public.stripe_events
  const { error: eventInsertError } = await supabaseAdmin
    .from('stripe_events')
    .insert({ id: event.id, event_type: event.type });

  if (eventInsertError) {
    const pgCode = (eventInsertError as { code?: string }).code;
    if (pgCode === '23505') {
      logEdgeEvent('info', {
        fn: FN_NAME,
        status: 200,
        stripeEventId: event.id,
        stripeEventType: event.type,
        message: 'Evento Stripe duplicado ignorado por idempotência.',
      });
      return webhookJsonResponse({ received: true, duplicate: true, type: event.type }, 200);
    }
    logEdgeEvent('error', {
      fn: FN_NAME,
      status: 500,
      stripeEventId: event.id,
      stripeEventType: event.type,
      message: sanitizeLogMessage(eventInsertError.message),
    });
    return webhookJsonResponse({ error: 'Erro interno ao registrar evento.' }, 500);
  }

  try {
    let targetBarbershopId: string | undefined;

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        const barbershopId =
          session.metadata?.barbershop_id || session.client_reference_id || undefined;
        targetBarbershopId = barbershopId;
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
          currentPeriodEnd = extractCurrentPeriodEnd(subscription);
        }

        const updatePayload: Record<string, unknown> = {
          subscription_status: subscriptionStatus,
          subscription_plan: subscriptionPlan,
          current_period_end: currentPeriodEnd,
        };
        if (customerId) {
          updatePayload.stripe_customer_id = customerId;
        }
        if (subscriptionId) {
          updatePayload.stripe_subscription_id = subscriptionId;
        }

        if (barbershopId) {
          const { error } = await supabaseAdmin
            .from('barbershops')
            .update(updatePayload)
            .eq('id', barbershopId);
          if (error) throw error;
        } else if (customerId) {
          const { error } = await supabaseAdmin
            .from('barbershops')
            .update(updatePayload)
            .eq('stripe_customer_id', customerId);
          if (error) throw error;
        }
        break;
      }

      case 'customer.subscription.updated': {
        const eventSub = event.data.object as Stripe.Subscription;
        // Re-fetch canonical subscription state from Stripe to resist out-of-order deliveries (V-05)
        const subscription = await stripe.subscriptions.retrieve(eventSub.id);
        const barbershopId =
          subscription.metadata?.barbershop_id || eventSub.metadata?.barbershop_id || undefined;
        targetBarbershopId = barbershopId;
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer?.id || null;

        const updatePayload: Record<string, unknown> = {
          stripe_subscription_id: subscription.id,
          subscription_status: subscription.status,
          subscription_plan: resolvePlanFromSubscription(
            subscription,
            monthlyPriceId,
            yearlyPriceId
          ),
          current_period_end: extractCurrentPeriodEnd(subscription),
        };
        if (customerId) {
          updatePayload.stripe_customer_id = customerId;
        }

        if (barbershopId) {
          const { error } = await supabaseAdmin
            .from('barbershops')
            .update(updatePayload)
            .eq('id', barbershopId);
          if (error) throw error;
        } else if (customerId) {
          const { error } = await supabaseAdmin
            .from('barbershops')
            .update(updatePayload)
            .eq('stripe_customer_id', customerId);
          if (error) throw error;
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const eventSub = event.data.object as Stripe.Subscription;
        const subscription = await stripe.subscriptions
          .retrieve(eventSub.id)
          .catch(() => eventSub);
        const barbershopId =
          subscription.metadata?.barbershop_id || eventSub.metadata?.barbershop_id || undefined;
        targetBarbershopId = barbershopId;
        const customerId =
          typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer?.id || null;

        let shopQuery = supabaseAdmin
          .from('barbershops')
          .select('id, stripe_subscription_id');
        if (barbershopId) {
          shopQuery = shopQuery.eq('id', barbershopId);
        } else if (customerId) {
          shopQuery = shopQuery.eq('stripe_customer_id', customerId);
        } else {
          break;
        }

        const { data: currentShop, error: lookupError } = await shopQuery.maybeSingle();
        if (lookupError) throw lookupError;
        if (!currentShop) break;

        // Ignore cancellation of an older/replaced subscription ID
        if (
          currentShop.stripe_subscription_id &&
          currentShop.stripe_subscription_id !== subscription.id
        ) {
          break;
        }

        const updatePayload = {
          subscription_status: 'canceled',
          current_period_end:
            extractCurrentPeriodEnd(subscription) || new Date().toISOString(),
        };

        const { error } = await supabaseAdmin
          .from('barbershops')
          .update(updatePayload)
          .eq('id', currentShop.id);
        if (error) throw error;
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        const customerId =
          typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id || null;
        const invoiceSubscriptionId = extractInvoiceSubscriptionId(invoice);

        if (customerId && invoiceSubscriptionId) {
          const { data: currentShop, error: lookupError } = await supabaseAdmin
            .from('barbershops')
            .select('id, stripe_subscription_id')
            .eq('stripe_customer_id', customerId)
            .maybeSingle();
          if (lookupError) throw lookupError;

          // Only downgrade to past_due when the failed invoice belongs to the active subscription (V-05)
          if (
            currentShop &&
            (!currentShop.stripe_subscription_id ||
              currentShop.stripe_subscription_id === invoiceSubscriptionId)
          ) {
            targetBarbershopId = currentShop.id;
            const { error } = await supabaseAdmin
              .from('barbershops')
              .update({ subscription_status: 'past_due' })
              .eq('id', currentShop.id);
            if (error) throw error;
          }
        }
        break;
      }

      default:
        break;
    }

    logEdgeEvent('info', {
      fn: FN_NAME,
      status: 200,
      stripeEventId: event.id,
      stripeEventType: event.type,
      barbershopId: targetBarbershopId,
      message: 'Evento Stripe processado com sucesso.',
    });

    return webhookJsonResponse({ received: true, type: event.type }, 200);
  } catch (err) {
    // Release idempotency lock on failure so Stripe automatic retries can succeed
    await supabaseAdmin.from('stripe_events').delete().eq('id', event.id);

    const safeMsg = sanitizeLogMessage(
      err instanceof Error ? err.message : 'Erro interno ao processar webhook.'
    );
    logEdgeEvent('error', {
      fn: FN_NAME,
      status: 500,
      stripeEventId: event.id,
      stripeEventType: event.type,
      message: safeMsg,
    });
    return webhookJsonResponse({ error: 'Erro interno ao processar evento.' }, 500);
  }
});
