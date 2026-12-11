/**
 * Public front-end configuration for BarberQueue (Etapa 2 & Etapa 3).
 *
 * SECURITY (RNF08 / RNF12): Only public values (SUPABASE_URL, SUPABASE_ANON_KEY, SITE_URL)
 * belong here. NEVER place service-role keys, Stripe secret keys, or webhook secrets in front-end files.
 */

const DEFAULT_PUBLIC_CONFIG = Object.freeze({
  supabaseUrl: 'https://gsojxucaqqmvacffjvvd.supabase.co',
  // Public legacy anon key (JWT). Safe for front-end; protected by RLS.
  supabaseAnonKey:
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imdzb2p4dWNhcXFtdmFjZmZqdnZkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY5MjY5MjYsImV4cCI6MjExMjUwMjkyNn0.hicVmNZzfgkGzNGv2zQTp267V9zNSLL-aNIel8xD35M',
  storageBucket: 'shop-logos',
  // Optional canonical SITE_URL override (e.g. 'https://barberqueue.web.app').
  // When empty, automatically resolves from window.location.origin (works on localhost & production domain).
  siteUrl: '',
});

export function getSupabaseConfig() {
  const runtime =
    typeof window !== 'undefined' &&
    window.__BARBERQUEUE_CONFIG__ &&
    typeof window.__BARBERQUEUE_CONFIG__ === 'object'
      ? window.__BARBERQUEUE_CONFIG__
      : {};

  const envSiteUrl =
    typeof process !== 'undefined' && process?.env?.SITE_URL ? process.env.SITE_URL : '';

  const supabaseUrl = String(runtime.supabaseUrl ?? DEFAULT_PUBLIC_CONFIG.supabaseUrl)
    .trim()
    .replace(/\/+$/, '');
  const supabaseAnonKey = String(
    runtime.supabaseAnonKey ?? DEFAULT_PUBLIC_CONFIG.supabaseAnonKey
  ).trim();
  const storageBucket =
    String(runtime.storageBucket ?? DEFAULT_PUBLIC_CONFIG.storageBucket).trim() || 'shop-logos';
  const siteUrl = String(runtime.siteUrl ?? (envSiteUrl || DEFAULT_PUBLIC_CONFIG.siteUrl))
    .trim()
    .replace(/\/+$/, '');

  return {
    supabaseUrl,
    supabaseAnonKey,
    storageBucket,
    siteUrl,
  };
}

/**
 * Resolves centralized SITE_URL for Supabase Auth redirects, Stripe Checkout/Portal returns,
 * and public share links across localhost, GitHub Pages subpaths, and production Hosting (RF16).
 */
export function resolveSiteUrl(pathname = '') {
  const { siteUrl } = getSupabaseConfig();
  let base = siteUrl;
  let inferredBasePath = '';

  if (!base) {
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
      const rawPath = String(window.location.pathname || '/');
      inferredBasePath = rawPath
        .replace(/\/b\/[a-z0-9-]+\/?$/i, '')
        .replace(/\/index\.html?$/i, '')
        .replace(/\/+$/, '');
      base = `${window.location.origin}${inferredBasePath}`;
    } else {
      base = 'http://localhost:8765';
    }
  }

  const cleanBase = String(base).replace(/\/+$/, '');
  if (!pathname) {
    return cleanBase;
  }
  const cleanPath = String(pathname).startsWith('/') ? pathname : `/${pathname}`;
  if (
    inferredBasePath &&
    (cleanPath === inferredBasePath ||
      cleanPath.startsWith(`${inferredBasePath}/`) ||
      cleanPath.startsWith(`${inferredBasePath}?`))
  ) {
    return `${window.location.origin}${cleanPath}`;
  }
  return `${cleanBase}${cleanPath}`;
}

export function isSupabaseConfigured(config = getSupabaseConfig()) {
  if (!config || typeof config !== 'object') return false;
  const { supabaseUrl, supabaseAnonKey } = config;
  if (!supabaseUrl || !supabaseAnonKey) return false;
  if (supabaseUrl.includes('<PROJECT_REF>') || supabaseAnonKey.includes('<SUPABASE_')) {
    return false;
  }
  return /^https?:\/\/.+/i.test(supabaseUrl);
}
