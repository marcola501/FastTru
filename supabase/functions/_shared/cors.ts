export const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') || '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, stripe-signature',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

export function resolveSafeReturnUrl(candidateUrl: unknown, fallbackOrigin: string | null): string {
  const configuredAppUrl = Deno.env.get('PUBLIC_APP_URL');
  const defaultBase = configuredAppUrl || fallbackOrigin || 'http://localhost:8765';

  if (typeof candidateUrl !== 'string' || !candidateUrl.trim()) {
    return defaultBase;
  }

  try {
    const parsedCandidate = new URL(candidateUrl);
    if (configuredAppUrl) {
      const allowedOrigin = new URL(configuredAppUrl).origin;
      if (parsedCandidate.origin !== allowedOrigin) {
        return configuredAppUrl;
      }
    }
    if (parsedCandidate.protocol !== 'http:' && parsedCandidate.protocol !== 'https:') {
      return defaultBase;
    }
    return parsedCandidate.toString();
  } catch {
    return defaultBase;
  }
}
