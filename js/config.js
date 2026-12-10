/**
 * Public front-end configuration for BarberQueue (Etapa 2).
 *
 * SECURITY (RNF08): Only public values (SUPABASE_URL and SUPABASE_ANON_KEY) belong here.
 * NEVER place service-role keys, Stripe secret keys, or webhook secrets in front-end files.
 */

const DEFAULT_PUBLIC_CONFIG = Object.freeze({
  supabaseUrl: 'https://gsojxucaqqmvacffjvvd.supabase.co',
  // Public legacy anon key (JWT). Safe for front-end; protected by RLS.
  supabaseAnonKey:
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imdzb2p4dWNhcXFtdmFjZmZqdnZkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY5MjY5MjYsImV4cCI6MjExMjUwMjkyNn0.hicVmNZzfgkGzNGv2zQTp267V9zNSLL-aNIel8xD35M',
  storageBucket: 'shop-logos',
});

export function getSupabaseConfig() {
  const runtime =
    typeof window !== 'undefined' &&
    window.__BARBERQUEUE_CONFIG__ &&
    typeof window.__BARBERQUEUE_CONFIG__ === 'object'
      ? window.__BARBERQUEUE_CONFIG__
      : {};

  const supabaseUrl = String(runtime.supabaseUrl ?? DEFAULT_PUBLIC_CONFIG.supabaseUrl)
    .trim()
    .replace(/\/+$/, '');
  const supabaseAnonKey = String(
    runtime.supabaseAnonKey ?? DEFAULT_PUBLIC_CONFIG.supabaseAnonKey
  ).trim();
  const storageBucket =
    String(runtime.storageBucket ?? DEFAULT_PUBLIC_CONFIG.storageBucket).trim() || 'shop-logos';

  return {
    supabaseUrl,
    supabaseAnonKey,
    storageBucket,
  };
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
