/**
 * Shared CORS allowlist, safe return URL resolver (`SITE_URL`), and
 * secret-redacting structured logger for BarberQueue Edge Functions
 * (RF16 / RNF08 / RNF11 / Pentest V-07).
 */

const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;

function normalizeOrigin(rawUrlOrOrigin: string | undefined | null): string | null {
  if (!rawUrlOrOrigin) return null;
  const trimmed = rawUrlOrOrigin.trim();
  if (!trimmed || trimmed === '*') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isLocalhostCorsEnabled(): boolean {
  return Deno.env.get('ALLOW_LOCALHOST_CORS') === 'true';
}

export function getConfiguredSiteUrl(): string | null {
  const raw = Deno.env.get('SITE_URL') || Deno.env.get('PUBLIC_APP_URL') || '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function getAllowedOrigins(): Set<string> {
  const allowed = new Set<string>();

  const siteOrigin = normalizeOrigin(getConfiguredSiteUrl());
  if (siteOrigin) {
    allowed.add(siteOrigin);
  }

  const rawList = Deno.env.get('ALLOWED_ORIGIN') || '';
  for (const item of rawList.split(',')) {
    const origin = normalizeOrigin(item);
    if (origin) {
      allowed.add(origin);
    }
  }

  return allowed;
}

export function isOriginAllowed(origin: string | null | undefined): boolean {
  if (!origin) return false;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;

  // V-07: Fail-closed — localhost only allowed when ALLOW_LOCALHOST_CORS === 'true'
  if (isLocalhostCorsEnabled() && LOCAL_DEV_ORIGIN_RE.test(normalized)) {
    return true;
  }

  const explicitOrigins = getAllowedOrigins();
  return explicitOrigins.has(normalized);
}

export function buildCorsHeaders(req?: Request): Record<string, string> {
  const requestOrigin = req?.headers.get('origin') || req?.headers.get('Origin') || null;
  const siteOrigin = normalizeOrigin(getConfiguredSiteUrl());

  let allowOrigin = siteOrigin || (isLocalhostCorsEnabled() ? 'http://localhost:8765' : 'null');
  if (requestOrigin && isOriginAllowed(requestOrigin)) {
    allowOrigin = normalizeOrigin(requestOrigin)!;
  }

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
}

export function handleCorsPreflightOrReject(req: Request): Response | null {
  const requestOrigin = req.headers.get('origin') || req.headers.get('Origin');
  if (requestOrigin && !isOriginAllowed(requestOrigin)) {
    return new Response(
      JSON.stringify({ error: 'Origem não autorizada pela política de CORS.' }),
      {
        status: 403,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Vary: 'Origin',
        },
      }
    );
  }

  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200, headers: buildCorsHeaders(req) });
  }

  return null;
}

export function jsonResponse(body: unknown, status = 200, req?: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...buildCorsHeaders(req),
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

/**
 * Server-to-server JSON response WITHOUT CORS headers for Stripe Webhooks (V-07).
 */
export function webhookJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export function resolveSafeReturnUrl(
  candidateUrl: unknown,
  fallbackOrigin: string | null
): string {
  const configuredSiteUrl = getConfiguredSiteUrl();
  const allowLocalhost = isLocalhostCorsEnabled();

  if (!configuredSiteUrl && !allowLocalhost) {
    throw new Error('SITE_URL não configurada nos Secrets de produção.');
  }

  const safeFallbackOrigin =
    fallbackOrigin && isOriginAllowed(fallbackOrigin) ? fallbackOrigin : null;
  const defaultBase = configuredSiteUrl || safeFallbackOrigin || 'http://localhost:8765';

  const requiredSubpath = (() => {
    if (!configuredSiteUrl) return '';
    try {
      const p = new URL(configuredSiteUrl).pathname.replace(/\/+$/, '');
      return p === '/' ? '' : p;
    } catch {
      return '';
    }
  })();

  if (typeof candidateUrl !== 'string' || !candidateUrl.trim()) {
    return defaultBase;
  }

  try {
    const parsedCandidate = new URL(candidateUrl);
    if (parsedCandidate.protocol !== 'http:' && parsedCandidate.protocol !== 'https:') {
      return defaultBase;
    }
    if (!isOriginAllowed(parsedCandidate.origin)) {
      return defaultBase;
    }

    // V-07: Enforce configured subpath prefix (e.g. /FastTru) on same-origin hosts like github.io
    if (requiredSubpath) {
      const configuredOrigin = normalizeOrigin(configuredSiteUrl);
      if (parsedCandidate.origin === configuredOrigin) {
        const candidatePath = parsedCandidate.pathname;
        if (
          candidatePath !== requiredSubpath &&
          !candidatePath.startsWith(`${requiredSubpath}/`)
        ) {
          return defaultBase;
        }
      }
    }

    return parsedCandidate.toString();
  } catch {
    return defaultBase;
  }
}

export function sanitizeLogMessage(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? '');
  return text
    .replace(/\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]+/g, '[REDACTED_STRIPE_KEY]')
    .replace(/\bwhsec_[A-Za-z0-9]+/g, '[REDACTED_WEBHOOK_SECRET]')
    .replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]+/g, '[REDACTED_SUPABASE_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:\d[ -]*?){13,19}\b/g, '[REDACTED_PAN]');
}

export interface SafeEdgeLogEntry {
  fn: 'create-checkout-session' | 'create-portal-session' | 'stripe-webhook';
  status: number;
  message: string;
  stripeEventId?: string;
  stripeEventType?: string;
  barbershopId?: string;
}

export function logEdgeEvent(
  level: 'info' | 'warn' | 'error',
  entry: SafeEdgeLogEntry
): void {
  const safePayload = {
    ts: new Date().toISOString(),
    level,
    fn: entry.fn,
    httpStatus: entry.status,
    ...(entry.stripeEventId ? { stripeEventId: String(entry.stripeEventId) } : {}),
    ...(entry.stripeEventType ? { stripeEventType: String(entry.stripeEventType) } : {}),
    ...(entry.barbershopId ? { barbershopId: String(entry.barbershopId) } : {}),
    message: sanitizeLogMessage(entry.message),
  };

  const serialized = JSON.stringify(safePayload);
  if (level === 'error') {
    console.error(serialized);
  } else if (level === 'warn') {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}
