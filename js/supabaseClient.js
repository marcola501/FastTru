import { isSubscriptionActive } from './billing.js';
import { getSupabaseConfig, isSupabaseConfigured, resolveSiteUrl } from './config.js';
import { createDefaultState } from './constants.js';
import { slugify } from './queueAlgorithm.js';

const AUTH_STORAGE_KEY = 'sb-barberqueue-auth-session-v2';
const SANDBOX_DB_KEY = 'sb-barberqueue-sandbox-db-v2';
const SANDBOX_AUTH_KEY = 'sb-barberqueue-sandbox-auth-v2';

const PROTECTED_BILLING_COLUMNS = [
  'stripe_customer_id',
  'stripe_subscription_id',
  'subscription_status',
  'subscription_plan',
  'current_period_end',
];

const SAFE_STORAGE_LOGO_RE =
  /^https:\/\/[a-z0-9-]+\.supabase\.co\/storage\/v1\/object\/public\/shop-logos\/[0-9a-f-]{36}\/[a-zA-Z0-9._-]+\.(jpg|jpeg|png|webp)$/i;

const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]+/g;
const CONTROL_AND_ANGLE_RE = /[\u0000-\u001F\u007F-\u009F<>]+/g;

function sanitizeServerQueueText(raw) {
  return String(raw ?? '')
    .replace(INVISIBLE_UNICODE_RE, '')
    .replace(CONTROL_AND_ANGLE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function encodeObjectPath(objectPath) {
  return String(objectPath || '')
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function resolveKeyValueStorage(customStorage) {
  if (customStorage !== undefined) return customStorage;
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function readJsonStorage(key, customStorage) {
  const store = resolveKeyValueStorage(customStorage);
  try {
    if (store && typeof store.getItem === 'function') {
      const raw = store.getItem(key);
      return raw ? JSON.parse(raw) : null;
    }
  } catch {
    return null;
  }
  return null;
}

function writeJsonStorage(key, value, customStorage) {
  const store = resolveKeyValueStorage(customStorage);
  try {
    if (store) {
      if (value === null || value === undefined) {
        store.removeItem?.(key);
      } else {
        store.setItem?.(key, JSON.stringify(value));
      }
    }
  } catch {
    // Ignore storage unavailability
  }
}

function safeParseJson(text) {
  if (!text || !String(text).trim()) {
    return { ok: true, value: null };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

function buildPostgresError(parsed, status, fallbackMsg) {
  const err = new Error(
    parsed?.message || parsed?.error_description || parsed?.error || fallbackMsg
  );
  if (parsed?.code) err.code = parsed.code;
  if (parsed?.details) err.details = parsed.details;
  if (parsed?.hint) err.hint = parsed.hint;
  err.status = status;
  return err;
}

function makeUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function parseAuthParamsFromUrl(rawHref) {
  try {
    const url = new URL(rawHref);
    const hashStr = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
    const hashParams = new URLSearchParams(hashStr);
    const searchParams = url.searchParams;

    const errorMsg =
      hashParams.get('error_description') ||
      searchParams.get('error_description') ||
      hashParams.get('error') ||
      searchParams.get('error') ||
      null;

    const accessToken = hashParams.get('access_token') || searchParams.get('access_token') || null;
    const refreshToken =
      hashParams.get('refresh_token') || searchParams.get('refresh_token') || null;
    const expiresIn = Number(
      hashParams.get('expires_in') || searchParams.get('expires_in') || 3600
    );
    const expiresAt = Number(hashParams.get('expires_at') || searchParams.get('expires_at') || 0);
    const type = hashParams.get('type') || searchParams.get('type') || null;

    const hasAuthArtifacts = Boolean(errorMsg || accessToken || type);
    return {
      url,
      hasAuthArtifacts,
      errorMsg,
      accessToken,
      refreshToken,
      expiresIn,
      expiresAt,
      type,
    };
  } catch {
    return null;
  }
}

function stripAuthArtifactsFromBrowserUrl(parsedUrl) {
  if (
    typeof window === 'undefined' ||
    !window.history ||
    typeof window.history.replaceState !== 'function'
  ) {
    return;
  }
  try {
    const clean = new URL(parsedUrl.toString());
    clean.hash = '';
    for (const key of [
      'access_token',
      'refresh_token',
      'expires_in',
      'expires_at',
      'token_type',
      'type',
      'error',
      'error_code',
      'error_description',
    ]) {
      clean.searchParams.delete(key);
    }
    window.history.replaceState({}, '', clean.toString());
  } catch {
    // Ignore history replace errors
  }
}

/**
 * Built-in zero-CDN Supabase client speaking standard Supabase GoTrue,
 * PostgREST (+ RPC), Storage, Edge Functions, and Realtime Phoenix WebSocket protocols.
 */
export function createNativeSupabaseClient(supabaseUrl, supabaseAnonKey, options = {}) {
  const baseUrl = String(supabaseUrl || '').replace(/\/+$/, '');
  const anonKey = String(supabaseAnonKey || '').trim();
  const fetchImpl = options.fetch || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
  const WebSocketImpl =
    options.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : undefined);
  const kvStorage = options.storage;
  const heartbeatIntervalMs = Number(options.heartbeatIntervalMs) || 25_000;
  const heartbeatTimeoutMs = Number(options.heartbeatTimeoutMs) || 10_000;

  let currentSession = readJsonStorage(AUTH_STORAGE_KEY, kvStorage);
  let refreshInFlight = null;
  const authListeners = new Set();
  const activeChannels = new Set();

  function notifyAuth(event, session) {
    for (const listener of authListeners) {
      try {
        listener(event, session);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  function syncRealtimeChannelsToken(session) {
    const nextToken = session?.access_token || anonKey;
    for (const ch of activeChannels) {
      try {
        ch.updateToken?.(nextToken);
      } catch {
        // Ignore channel token sync failure
      }
    }
  }

  function persistSession(session, eventName) {
    currentSession = session || null;
    writeJsonStorage(AUTH_STORAGE_KEY, currentSession, kvStorage);
    syncRealtimeChannelsToken(currentSession);
    if (eventName) {
      notifyAuth(eventName, currentSession);
    }
  }

  async function performRefresh() {
    if (!currentSession?.refresh_token || !fetchImpl) {
      return currentSession;
    }
    const refreshTokenSnapshot = currentSession.refresh_token;
    try {
      const res = await fetchImpl(`${baseUrl}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: {
          apikey: anonKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ refresh_token: refreshTokenSnapshot }),
      });
      if (!res.ok) {
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          persistSession(null, 'SIGNED_OUT');
          return null;
        }
        return currentSession;
      }
      const text = await res.text();
      const { ok, value: data } = safeParseJson(text);
      if (!ok || !data?.access_token) {
        return currentSession;
      }
      const refreshed = {
        access_token: data.access_token,
        refresh_token: data.refresh_token || refreshTokenSnapshot,
        expires_at:
          data.expires_at || Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
        user: data.user || currentSession?.user || null,
      };
      persistSession(refreshed, 'TOKEN_REFRESHED');
      return refreshed;
    } catch {
      return currentSession;
    }
  }

  async function ensureFreshSession() {
    if (!currentSession) return null;
    const expiresAtSec = Number(currentSession.expires_at || 0);
    const nowSec = Math.floor(Date.now() / 1000);
    if (expiresAtSec && expiresAtSec - nowSec > 60) {
      return currentSession;
    }
    if (!currentSession.refresh_token || !fetchImpl) {
      return currentSession;
    }

    // V-06: Single-flight mutex prevents refresh_token reuse race across parallel queries
    if (!refreshInFlight) {
      refreshInFlight = performRefresh().finally(() => {
        refreshInFlight = null;
      });
    }
    return refreshInFlight;
  }

  async function buildHeaders(extra = {}) {
    const session = await ensureFreshSession();
    const token = session?.access_token || anonKey;
    return {
      apikey: anonKey,
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  const auth = {
    async getSession() {
      const session = await ensureFreshSession();
      return { data: { session }, error: null };
    },

    async getUser() {
      const session = await ensureFreshSession();
      if (!session?.access_token) {
        return { data: { user: null }, error: null };
      }
      if (!fetchImpl) {
        return { data: { user: session.user || null }, error: null };
      }
      try {
        const res = await fetchImpl(`${baseUrl}/auth/v1/user`, {
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${session.access_token}`,
          },
        });
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            persistSession(null, 'SIGNED_OUT');
          }
          return { data: { user: null }, error: new Error('Sessão expirada.') };
        }
        const text = await res.text();
        const { ok, value: user } = safeParseJson(text);
        if (!ok || !user) {
          return { data: { user: null }, error: new Error('Resposta inválida do servidor Auth.') };
        }
        if (currentSession) {
          currentSession = { ...currentSession, user };
          writeJsonStorage(AUTH_STORAGE_KEY, currentSession, kvStorage);
        }
        return { data: { user }, error: null };
      } catch (err) {
        return { data: { user: session.user || null }, error: err };
      }
    },

    async signUp({ email, password, options: signUpOptions } = {}) {
      if (!fetchImpl) return { data: null, error: new Error('Fetch indisponível.') };
      try {
        const emailRedirectTo = signUpOptions?.emailRedirectTo || resolveSiteUrl('/');
        const signupUrl = `${baseUrl}/auth/v1/signup?redirect_to=${encodeURIComponent(emailRedirectTo)}`;
        const body = {
          email,
          password,
          ...(signUpOptions?.data && typeof signUpOptions.data === 'object'
            ? { data: signUpOptions.data }
            : {}),
        };
        const res = await fetchImpl(signupUrl, {
          method: 'POST',
          headers: {
            apikey: anonKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        const { value: payload } = safeParseJson(text);
        const safePayload = payload || {};
        if (!res.ok) {
          return {
            data: { user: null, session: null },
            error: new Error(
              safePayload.msg ||
                safePayload.error_description ||
                safePayload.message ||
                'Erro ao cadastrar conta.'
            ),
          };
        }

        const session = safePayload.access_token
          ? {
              access_token: safePayload.access_token,
              refresh_token: safePayload.refresh_token,
              expires_at:
                safePayload.expires_at ||
                Math.floor(Date.now() / 1000) + Number(safePayload.expires_in || 3600),
              user: safePayload.user,
            }
          : null;
        const user = safePayload.user || (safePayload.id ? safePayload : null);

        if (session) {
          persistSession(session, 'SIGNED_IN');
        }
        return { data: { user, session }, error: null };
      } catch (err) {
        return { data: { user: null, session: null }, error: err };
      }
    },

    async signInWithPassword({ email, password }) {
      if (!fetchImpl) return { data: null, error: new Error('Fetch indisponível.') };
      try {
        const res = await fetchImpl(`${baseUrl}/auth/v1/token?grant_type=password`, {
          method: 'POST',
          headers: {
            apikey: anonKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email, password }),
        });
        const text = await res.text();
        const { value: payload } = safeParseJson(text);
        const safePayload = payload || {};
        if (!res.ok) {
          return {
            data: { user: null, session: null },
            error: new Error(
              safePayload.error_description ||
                safePayload.msg ||
                safePayload.message ||
                'E-mail ou senha inválidos.'
            ),
          };
        }

        const session = {
          access_token: safePayload.access_token,
          refresh_token: safePayload.refresh_token,
          expires_at:
            safePayload.expires_at ||
            Math.floor(Date.now() / 1000) + Number(safePayload.expires_in || 3600),
          user: safePayload.user,
        };
        persistSession(session, 'SIGNED_IN');
        return { data: { user: safePayload.user, session }, error: null };
      } catch (err) {
        return { data: { user: null, session: null }, error: err };
      }
    },

    async resetPasswordForEmail(email, { redirectTo } = {}) {
      if (!fetchImpl) return { data: null, error: new Error('Fetch indisponível.') };
      const cleanEmail = String(email || '').trim();
      if (!cleanEmail) {
        return { data: null, error: new Error('Informe seu e-mail para recuperar a senha.') };
      }
      try {
        const targetRedirect = redirectTo || resolveSiteUrl('/');
        const recoverUrl = `${baseUrl}/auth/v1/recover?redirect_to=${encodeURIComponent(targetRedirect)}`;
        const res = await fetchImpl(recoverUrl, {
          method: 'POST',
          headers: {
            apikey: anonKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email: cleanEmail }),
        });
        const text = await res.text();
        const { value: payload } = safeParseJson(text);
        if (!res.ok) {
          return {
            data: null,
            error: new Error(
              payload?.msg ||
                payload?.error_description ||
                payload?.message ||
                'Não foi possível enviar o e-mail de recuperação.'
            ),
          };
        }
        return { data: {}, error: null };
      } catch (err) {
        return { data: null, error: err };
      }
    },

    async updateUser(attributes = {}) {
      if (!fetchImpl) return { data: { user: null }, error: new Error('Fetch indisponível.') };
      const session = await ensureFreshSession();
      if (!session?.access_token) {
        return { data: { user: null }, error: new Error('Sessão expirada. Faça login novamente.') };
      }
      try {
        const res = await fetchImpl(`${baseUrl}/auth/v1/user`, {
          method: 'PUT',
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(attributes),
        });
        const text = await res.text();
        const { ok, value: payload } = safeParseJson(text);
        if (!res.ok || !ok) {
          return {
            data: { user: null },
            error: new Error(
              payload?.msg ||
                payload?.error_description ||
                payload?.message ||
                'Não foi possível atualizar os dados da conta.'
            ),
          };
        }
        const updatedUser = payload?.user || payload;
        const nextSession = {
          ...session,
          user: updatedUser || session.user,
        };
        persistSession(nextSession, 'USER_UPDATED');
        return { data: { user: nextSession.user }, error: null };
      } catch (err) {
        return { data: { user: null }, error: err };
      }
    },

    async handleAuthCallbackFromUrl(
      rawHref = typeof window !== 'undefined' ? window.location?.href : ''
    ) {
      if (!rawHref) return { data: { type: null, session: null }, error: null };
      const parsed = parseAuthParamsFromUrl(rawHref);
      if (!parsed || !parsed.hasAuthArtifacts) {
        return { data: { type: null, session: null }, error: null };
      }

      stripAuthArtifactsFromBrowserUrl(parsed.url);

      if (parsed.errorMsg) {
        return {
          data: { type: parsed.type, session: null },
          error: new Error(parsed.errorMsg),
        };
      }

      if (!parsed.accessToken) {
        return { data: { type: parsed.type, session: null }, error: null };
      }

      let user = null;
      if (fetchImpl) {
        try {
          const res = await fetchImpl(`${baseUrl}/auth/v1/user`, {
            headers: {
              apikey: anonKey,
              Authorization: `Bearer ${parsed.accessToken}`,
            },
          });
          if (res.ok) {
            const text = await res.text();
            const { ok, value } = safeParseJson(text);
            if (ok && value) user = value;
          }
        } catch {
          // Ignore network error during user fetch; session remains usable
        }
      }

      const nextSession = {
        access_token: parsed.accessToken,
        refresh_token: parsed.refreshToken || null,
        expires_at:
          parsed.expiresAt || Math.floor(Date.now() / 1000) + Number(parsed.expiresIn || 3600),
        user,
      };

      const evtName = parsed.type === 'recovery' ? 'PASSWORD_RECOVERY' : 'SIGNED_IN';
      persistSession(nextSession, evtName);
      return { data: { type: parsed.type || 'signup', session: nextSession }, error: null };
    },

    async signOut() {
      const session = currentSession;
      persistSession(null, 'SIGNED_OUT');
      if (session?.access_token && fetchImpl) {
        await fetchImpl(`${baseUrl}/auth/v1/logout`, {
          method: 'POST',
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${session.access_token}`,
          },
        }).catch(() => {});
      }
      return { error: null };
    },

    onAuthStateChange(callback) {
      authListeners.add(callback);
      return {
        data: {
          subscription: {
            unsubscribe: () => authListeners.delete(callback),
          },
        },
      };
    },
  };

  async function rpc(fnName, args = {}) {
    if (!fetchImpl) {
      return { data: null, error: new Error('Fetch indisponível.') };
    }
    try {
      const headers = await buildHeaders({ 'Content-Type': 'application/json' });
      const res = await fetchImpl(`${baseUrl}/rest/v1/rpc/${encodeURIComponent(fnName)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(args ?? {}),
      });
      const text = await res.text();
      const { ok, value: parsed } = safeParseJson(text);
      if (!res.ok) {
        return {
          data: null,
          error: buildPostgresError(
            parsed,
            res.status,
            `Erro ao executar operação no servidor (HTTP ${res.status}).`
          ),
        };
      }
      if (!ok) {
        return {
          data: null,
          error: new Error(`Resposta inválida recebida do servidor (HTTP ${res.status}).`),
        };
      }
      return { data: parsed, error: null };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  function from(table) {
    let method = 'GET';
    let selectCols = '*';
    let bodyPayload = undefined;
    const filters = [];
    const orders = [];
    let limitCount = null;
    let expectSingle = false;
    let expectMaybeSingle = false;
    let returnRepresentation = false;

    const builder = {
      select(cols = '*') {
        selectCols = cols;
        if (method !== 'GET') {
          returnRepresentation = true;
        }
        return builder;
      },
      insert(values) {
        method = 'POST';
        bodyPayload = values;
        returnRepresentation = true;
        return builder;
      },
      update(values) {
        method = 'PATCH';
        bodyPayload = values;
        returnRepresentation = true;
        return builder;
      },
      delete() {
        method = 'DELETE';
        returnRepresentation = true;
        return builder;
      },
      eq(col, val) {
        filters.push([col, `eq.${val}`]);
        return builder;
      },
      in(col, vals) {
        const list = Array.isArray(vals)
          ? vals.map((v) => `"${String(v).replace(/"/g, '\\"')}"`).join(',')
          : '';
        filters.push([col, `in.(${list})`]);
        return builder;
      },
      gte(col, val) {
        filters.push([col, `gte.${val}`]);
        return builder;
      },
      order(col, { ascending = true } = {}) {
        orders.push(`${col}.${ascending ? 'asc' : 'desc'}`);
        return builder;
      },
      limit(count) {
        limitCount = Number(count);
        return builder;
      },
      single() {
        expectSingle = true;
        return builder;
      },
      maybeSingle() {
        expectMaybeSingle = true;
        return builder;
      },
      async execute() {
        if (!fetchImpl) {
          return { data: null, error: new Error('Fetch indisponível.') };
        }
        const params = new URLSearchParams();
        if (selectCols) {
          params.set('select', selectCols);
        }
        for (const [col, expr] of filters) {
          params.append(col, expr);
        }
        if (orders.length > 0) {
          params.set('order', orders.join(','));
        }
        if (limitCount !== null && Number.isFinite(limitCount)) {
          params.set('limit', String(limitCount));
        }

        const extraHeaders = {};
        if (method !== 'GET') {
          extraHeaders['Content-Type'] = 'application/json';
          extraHeaders.Prefer = returnRepresentation ? 'return=representation' : 'return=minimal';
        }

        try {
          const headers = await buildHeaders(extraHeaders);
          const res = await fetchImpl(
            `${baseUrl}/rest/v1/${encodeURIComponent(table)}?${params.toString()}`,
            {
              method,
              headers,
              body: bodyPayload !== undefined ? JSON.stringify(bodyPayload) : undefined,
            }
          );

          const text = await res.text();
          const { ok, value: parsed } = safeParseJson(text);

          if (!res.ok) {
            return {
              data: null,
              error: buildPostgresError(parsed, res.status, `Erro Postgres (${res.status})`),
            };
          }

          if (!ok) {
            return {
              data: null,
              error: new Error(`Resposta não-JSON recebida do servidor (HTTP ${res.status}).`),
            };
          }

          if (expectSingle) {
            const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
            if (list.length === 0) {
              return { data: null, error: new Error('Registro não encontrado.') };
            }
            return { data: list[0], error: null };
          }

          if (expectMaybeSingle) {
            const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
            return { data: list[0] ?? null, error: null };
          }

          return { data: parsed, error: null };
        } catch (err) {
          return { data: null, error: err };
        }
      },
      then(onFulfilled, onRejected) {
        return builder.execute().then(onFulfilled, onRejected);
      },
    };

    return builder;
  }

  const storage = {
    from(bucket) {
      const safeBucket = encodeURIComponent(bucket);
      return {
        async upload(objectPath, fileOrBlob, { contentType = 'image/jpeg', upsert = true } = {}) {
          if (!fetchImpl) return { data: null, error: new Error('Fetch indisponível.') };
          try {
            const headers = await buildHeaders({
              'Content-Type': contentType,
              'x-upsert': upsert ? 'true' : 'false',
            });
            const encodedPath = encodeObjectPath(objectPath);
            const res = await fetchImpl(`${baseUrl}/storage/v1/object/${safeBucket}/${encodedPath}`, {
              method: 'POST',
              headers,
              body: fileOrBlob,
            });
            const text = await res.text();
            const { value: parsed } = safeParseJson(text);
            if (!res.ok) {
              return {
                data: null,
                error: new Error(
                  parsed?.message || parsed?.error || 'Falha no upload para o Supabase Storage.'
                ),
              };
            }
            return { data: { path: objectPath, ...(parsed || {}) }, error: null };
          } catch (err) {
            return { data: null, error: err };
          }
        },

        async remove(paths = []) {
          if (!fetchImpl) return { data: null, error: new Error('Fetch indisponível.') };
          try {
            const headers = await buildHeaders({ 'Content-Type': 'application/json' });
            const res = await fetchImpl(`${baseUrl}/storage/v1/object/${safeBucket}`, {
              method: 'DELETE',
              headers,
              body: JSON.stringify({ prefixes: paths }),
            });
            const text = await res.text();
            const { value: parsed } = safeParseJson(text);
            if (!res.ok) {
              return {
                data: null,
                error: new Error(parsed?.message || 'Erro ao remover arquivo do Storage.'),
              };
            }
            return { data: parsed, error: null };
          } catch (err) {
            return { data: null, error: err };
          }
        },

        getPublicUrl(objectPath) {
          const encodedPath = encodeObjectPath(objectPath);
          return {
            data: {
              publicUrl: `${baseUrl}/storage/v1/object/public/${safeBucket}/${encodedPath}`,
            },
          };
        },
      };
    },
  };

  const functions = {
    async invoke(fnName, { body } = {}) {
      if (!fetchImpl) return { data: null, error: new Error('Fetch indisponível.') };
      try {
        const headers = await buildHeaders({ 'Content-Type': 'application/json' });
        const res = await fetchImpl(`${baseUrl}/functions/v1/${encodeURIComponent(fnName)}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body ?? {}),
        });
        const text = await res.text();
        const { value: parsed } = safeParseJson(text);
        if (!res.ok) {
          const err = new Error(
            parsed?.error || parsed?.message || `Falha na Edge Function ${fnName}`
          );
          err.status = res.status;
          return { data: parsed, error: err };
        }
        return { data: parsed, error: null };
      } catch (err) {
        return { data: null, error: err };
      }
    },
  };

  function channel(name) {
    const bindings = [];
    let ws = null;
    let heartbeatTimer = null;
    let heartbeatTimeoutTimer = null;
    let pendingHeartbeatRef = null;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let refCounter = 1;
    let closed = false;

    const topic = `realtime:${name}`;
    const wsBase = baseUrl.replace(/^http/i, 'ws');

    function clearHeartbeatTimers() {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (heartbeatTimeoutTimer) {
        clearTimeout(heartbeatTimeoutTimer);
        heartbeatTimeoutTimer = null;
      }
      pendingHeartbeatRef = null;
    }

    function clearTimers() {
      clearHeartbeatTimers();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    const ch = {
      on(type, filterConfig, callback) {
        if (type === 'postgres_changes') {
          bindings.push({ config: filterConfig, callback });
        }
        return ch;
      },

      updateToken(accessToken) {
        const openState = WebSocketImpl?.OPEN ?? 1;
        if (ws && ws.readyState === openState) {
          try {
            ws.send(
              JSON.stringify({
                topic,
                event: 'access_token',
                payload: { access_token: accessToken || anonKey },
                ref: String(refCounter++),
              })
            );
          } catch {
            // Ignore send error on closing socket
          }
        }
      },

      subscribe(statusCallback) {
        if (typeof WebSocketImpl === 'undefined') {
          statusCallback?.('CLOSED');
          return ch;
        }

        closed = false;
        activeChannels.add(ch);

        const scheduleReconnect = () => {
          if (closed || reconnectTimer) return;
          const delays = [1000, 2000, 4000, 8000, 15000];
          const delay = delays[Math.min(reconnectAttempt, delays.length - 1)];
          reconnectAttempt += 1;
          statusCallback?.('RECONNECTING');
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!closed) {
              connectSocket();
            }
          }, delay);
        };

        const connectSocket = () => {
          if (closed) return;
          clearHeartbeatTimers();

          try {
            const socket = new WebSocketImpl(
              `${wsBase}/realtime/v1/websocket?apikey=${encodeURIComponent(anonKey)}&vsn=1.0.0`
            );
            ws = socket;
            const openState = WebSocketImpl.OPEN ?? 1;

            socket.addEventListener('open', async () => {
              if (closed || ws !== socket) return;
              const session = await ensureFreshSession();
              if (closed || ws !== socket) return;
              const joinPayload = {
                topic,
                event: 'phx_join',
                payload: {
                  config: {
                    broadcast: { self: false },
                    presence: { key: '' },
                    postgres_changes: bindings.map((b) => ({
                      event: b.config.event || '*',
                      schema: b.config.schema || 'public',
                      table: b.config.table,
                      filter: b.config.filter || undefined,
                    })),
                  },
                  access_token: session?.access_token || anonKey,
                },
                ref: String(refCounter++),
              };
              socket.send(JSON.stringify(joinPayload));

              heartbeatTimer = setInterval(() => {
                if (ws !== socket || socket.readyState !== openState) return;
                if (pendingHeartbeatRef !== null) {
                  // Zombie connection detected: previous heartbeat never acknowledged
                  statusCallback?.('TIMED_OUT');
                  try {
                    socket.close();
                  } catch {
                    // Ignore close error
                  }
                  return;
                }
                const hbRef = String(refCounter++);
                pendingHeartbeatRef = hbRef;
                socket.send(
                  JSON.stringify({
                    topic: 'phoenix',
                    event: 'heartbeat',
                    payload: {},
                    ref: hbRef,
                  })
                );

                heartbeatTimeoutTimer = setTimeout(() => {
                  if (ws === socket && pendingHeartbeatRef === hbRef) {
                    pendingHeartbeatRef = null;
                    statusCallback?.('TIMED_OUT');
                    try {
                      socket.close();
                    } catch {
                      // Ignore close error
                    }
                  }
                }, heartbeatTimeoutMs);
              }, heartbeatIntervalMs);
            });

            socket.addEventListener('message', (evt) => {
              try {
                const msg = JSON.parse(String(evt.data));
                if (msg.event === 'phx_reply' && msg.topic === 'phoenix') {
                  if (pendingHeartbeatRef !== null) {
                    pendingHeartbeatRef = null;
                  }
                  if (heartbeatTimeoutTimer) {
                    clearTimeout(heartbeatTimeoutTimer);
                    heartbeatTimeoutTimer = null;
                  }
                  return;
                }
                if (
                  msg.event === 'phx_reply' &&
                  msg.topic === topic &&
                  msg.payload?.status === 'ok'
                ) {
                  reconnectAttempt = 0;
                  statusCallback?.('SUBSCRIBED');
                  return;
                }
                if (msg.event === 'postgres_changes') {
                  const change = msg.payload?.data || msg.payload;
                  for (const b of bindings) {
                    if (!b.config.table || b.config.table === change?.table) {
                      b.callback(change);
                    }
                  }
                }
              } catch {
                // Ignore malformed frames
              }
            });

            socket.addEventListener('error', () => {
              if (closed || ws !== socket) return;
              statusCallback?.('CHANNEL_ERROR');
            });

            socket.addEventListener('close', () => {
              clearHeartbeatTimers();
              if (closed) {
                statusCallback?.('CLOSED');
                return;
              }
              scheduleReconnect();
            });
          } catch {
            statusCallback?.('CHANNEL_ERROR');
            scheduleReconnect();
          }
        };

        connectSocket();
        return ch;
      },

      unsubscribe() {
        closed = true;
        clearTimers();
        if (ws) {
          try {
            ws.close();
          } catch {
            // Ignore close errors
          }
          ws = null;
        }
        activeChannels.delete(ch);
      },
    };

    return ch;
  }

  function removeChannel(ch) {
    ch?.unsubscribe?.();
  }

  return {
    auth,
    rpc,
    from,
    storage,
    functions,
    channel,
    removeChannel,
    isSandbox: false,
  };
}

/**
 * In-memory / local sandbox Supabase emulator used in automated tests
 * or when explicitly requested via `?sandbox=1`.
 * Enforces 100% parity with migrations 0001..0005 (RLS, RPCs, state machine, snapshots, ticks).
 */
export function createSandboxSupabaseClient({ persistToBrowser = false, initialDb = null } = {}) {
  const createSeedDb = () => {
    const seed = createDefaultState(Date.now());
    const ownerId = '00000000-0000-4000-8000-000000000101';
    const shopId = '00000000-0000-4000-8000-000000000001';
    const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString();

    const services = seed.services.map((s, index) => ({
      id: `00000000-0000-4000-8000-00000000020${index + 1}`,
      barbershop_id: shopId,
      name: s.name,
      category: s.category,
      price: s.price,
      duration_min: s.durationMin,
      description: s.description,
      created_at: new Date().toISOString(),
    }));

    const products = seed.products.map((p, index) => ({
      id: `00000000-0000-4000-8000-00000000030${index + 1}`,
      barbershop_id: shopId,
      name: p.name,
      category: p.category,
      price: p.price,
      stock: p.availability,
      description: p.description,
      created_at: new Date().toISOString(),
    }));

    const srvIdMap = new Map(seed.services.map((s, idx) => [s.id, services[idx].id]));
    const srvById = new Map(services.map((s) => [s.id, s]));
    const queue_entries = seed.queue.map((q, index) => {
      const mappedSrvId = srvIdMap.get(q.serviceId) || services[0].id;
      const srv = srvById.get(mappedSrvId) || services[0];
      return {
        id: `00000000-0000-4000-8000-00000000040${index + 1}`,
        barbershop_id: shopId,
        client_name: q.customerName,
        service_id: mappedSrvId,
        note: q.notes || '',
        status: q.status,
        joined_at: new Date(q.joinedAt).toISOString(),
        started_at: q.startedAt ? new Date(q.startedAt).toISOString() : null,
        completed_at: null,
        service_name_snapshot: srv.name,
        service_price_snapshot: srv.price,
        service_duration_snapshot: srv.duration_min,
      };
    });

    return {
      users: [
        {
          id: ownerId,
          email: 'dono@barberqueue.demo',
          password: 'demo-password-123',
          user_metadata: { shop_name: seed.shop.name },
        },
      ],
      barbershops: [
        {
          id: shopId,
          owner_id: ownerId,
          slug: slugify(seed.shop.name),
          name: seed.shop.name,
          slogan: seed.shop.slogan,
          address: seed.shop.address,
          phone: seed.shop.phone,
          hours: seed.shop.hours,
          barbers_count: seed.shop.barbersCount,
          is_open: seed.shop.isOpen,
          theme_id: seed.shop.accentColor,
          show_products_tab: seed.shop.showProducts,
          logo_url: null,
          stripe_customer_id: 'cus_sandbox_demo',
          stripe_subscription_id: 'sub_sandbox_demo',
          subscription_status: 'active',
          subscription_plan: 'monthly',
          current_period_end: futureIso,
          created_at: new Date().toISOString(),
        },
      ],
      services,
      products,
      queue_entries,
      shop_realtime_ticks: [
        {
          barbershop_id: shopId,
          updated_at: new Date().toISOString(),
          event_source: 'barbershops',
        },
      ],
      stripe_events: [],
      logos: {},
    };
  };

  let db =
    initialDb ||
    (persistToBrowser ? readJsonStorage(SANDBOX_DB_KEY) : null) ||
    createSeedDb();
  if (!Array.isArray(db.shop_realtime_ticks)) db.shop_realtime_ticks = [];
  if (!Array.isArray(db.stripe_events)) db.stripe_events = [];

  let session = persistToBrowser ? readJsonStorage(SANDBOX_AUTH_KEY) : null;

  const authListeners = new Set();
  const localChannels = new Set();
  const bc =
    persistToBrowser && typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel('barberqueue_sandbox_realtime')
      : null;

  function saveDb() {
    if (persistToBrowser) {
      writeJsonStorage(SANDBOX_DB_KEY, db);
    }
  }

  function saveSession(nextSession, evt) {
    session = nextSession;
    if (persistToBrowser) {
      writeJsonStorage(SANDBOX_AUTH_KEY, session);
    }
    if (evt) {
      for (const cb of authListeners) {
        cb(evt, session);
      }
    }
  }

  function emitRealtimeChange(table, eventType, newRow, oldRow) {
    const payload = {
      schema: 'public',
      table,
      eventType,
      new: newRow ? { ...newRow } : null,
      old: oldRow ? { ...oldRow } : null,
    };

    for (const ch of localChannels) {
      ch._dispatch(payload);
    }
    bc?.postMessage(payload);
  }

  function touchShopRealtimeTick(barbershopId, eventSource = 'queue') {
    if (!barbershopId || !findShop(barbershopId)) return;
    const nowIso = new Date().toISOString();
    const existing = db.shop_realtime_ticks.find((t) => t.barbershop_id === barbershopId);
    if (existing) {
      const prev = { ...existing };
      existing.updated_at = nowIso;
      existing.event_source = eventSource;
      emitRealtimeChange('shop_realtime_ticks', 'UPDATE', existing, prev);
    } else {
      const created = {
        barbershop_id: barbershopId,
        updated_at: nowIso,
        event_source: eventSource,
      };
      db.shop_realtime_ticks.push(created);
      emitRealtimeChange('shop_realtime_ticks', 'INSERT', created, null);
    }
  }

  if (bc) {
    bc.addEventListener('message', (e) => {
      if (persistToBrowser) {
        const fresh = readJsonStorage(SANDBOX_DB_KEY);
        if (fresh) db = fresh;
      }
      for (const ch of localChannels) {
        ch._dispatch(e.data);
      }
    });
  }

  function findShop(shopId) {
    return db.barbershops.find((b) => b.id === shopId) || null;
  }

  function validateBarbershopFields(fields) {
    if (fields.name !== undefined) {
      const len = String(fields.name || '').trim().length;
      if (len < 1 || len > 80) {
        throw new Error('O nome da barbearia deve ter entre 1 e 80 caracteres.');
      }
    }
    if (fields.slogan !== undefined && String(fields.slogan).length > 140) {
      throw new Error('O slogan deve ter no máximo 140 caracteres.');
    }
    if (fields.address !== undefined && String(fields.address).length > 160) {
      throw new Error('O endereço deve ter no máximo 160 caracteres.');
    }
    if (fields.phone !== undefined && String(fields.phone).length > 40) {
      throw new Error('O telefone deve ter no máximo 40 caracteres.');
    }
    if (fields.hours !== undefined && String(fields.hours).length > 80) {
      throw new Error('O horário deve ter no máximo 80 caracteres.');
    }
    if (fields.logo_url !== undefined && fields.logo_url !== null) {
      if (!SAFE_STORAGE_LOGO_RE.test(String(fields.logo_url))) {
        throw new Error('URL de logo inválida: permitido apenas bucket público shop-logos.');
      }
    }
  }

  function validateCatalogDescription(fields) {
    if (fields.description !== undefined && String(fields.description).length > 240) {
      throw new Error('A descrição deve ter no máximo 240 caracteres.');
    }
  }

  function checkOwnerAndSub(shopId, requireActiveSub = true) {
    const uid = session?.user?.id;
    if (!uid) {
      throw new Error('Autenticação obrigatória (RLS).');
    }
    const shop = findShop(shopId);
    if (!shop || shop.owner_id !== uid) {
      throw new Error('Permissão negada: você não é o proprietário desta barbearia (RLS).');
    }
    if (requireActiveSub && !isSubscriptionActive(shop)) {
      throw new Error('Permissão negada: assinatura da barbearia está inativa ou cancelada (RLS).');
    }
    return shop;
  }

  function insertValidatedQueueEntry({ shop, clientName, serviceId, note }) {
    if (!shop || !shop.is_open || !isSubscriptionActive(shop)) {
      throw new Error('RLS: fila fechada ou assinatura inativa para novas entradas.');
    }

    const cleanName = sanitizeServerQueueText(clientName);
    const cleanNote = sanitizeServerQueueText(note);

    if (cleanName.length < 2 || cleanName.length > 48) {
      throw new Error('Informe um nome válido entre 2 e 48 caracteres.');
    }
    if (cleanNote.length > 80) {
      throw new Error('A observação deve ter no máximo 80 caracteres.');
    }

    const service = db.services.find(
      (s) => s.id === serviceId && s.barbershop_id === shop.id
    );
    if (!service) {
      throw new Error('Serviço inválido para esta barbearia.');
    }

    const activeCount = db.queue_entries.filter(
      (q) =>
        q.barbershop_id === shop.id &&
        (q.status === 'waiting' || q.status === 'in_service')
    ).length;
    if (activeCount >= 60) {
      throw new Error(
        'A fila atingiu o limite máximo de 60 clientes ativos. Aguarde o andamento dos atendimentos.'
      );
    }

    // V-01: Unconditionally enforce server-generated id and joined_at = now()
    const nowMs = Date.now();
    const joinedIso = new Date(nowMs).toISOString();
    const lowerName = cleanName.toLowerCase();

    const hasActiveDuplicate = db.queue_entries.some(
      (q) =>
        q.barbershop_id === shop.id &&
        (q.status === 'waiting' || q.status === 'in_service') &&
        String(q.client_name || '').toLowerCase() === lowerName
    );
    if (hasActiveDuplicate) {
      throw new Error(
        'Já existe um cliente com este nome na fila ativa. Aguarde ou acrescente o sobrenome.'
      );
    }

    const hasRecentSameName = db.queue_entries.some((q) => {
      if (q.barbershop_id !== shop.id) return false;
      if (String(q.client_name || '').toLowerCase() !== lowerName) return false;
      const qMs = Date.parse(String(q.joined_at || '')) || 0;
      return qMs > nowMs - 60_000;
    });
    if (hasRecentSameName) {
      throw new Error(
        'Entrada recente já registrada para este nome. Aguarde 1 minuto antes de tentar novamente.'
      );
    }

    const recentBurstCount = db.queue_entries.filter((q) => {
      if (q.barbershop_id !== shop.id) return false;
      const qMs = Date.parse(String(q.joined_at || '')) || 0;
      return qMs > nowMs - 15_000;
    }).length;

    if (recentBurstCount >= 5) {
      throw new Error(
        'Muitas entradas seguidas na fila. Aguarde alguns segundos e tente novamente.'
      );
    }

    const row = {
      id: makeUuid(),
      barbershop_id: shop.id,
      client_name: cleanName,
      service_id: service.id,
      note: cleanNote,
      status: 'waiting',
      joined_at: joinedIso,
      started_at: null,
      completed_at: null,
      service_name_snapshot: service.name,
      service_price_snapshot: service.price,
      service_duration_snapshot: service.duration_min,
    };
    db.queue_entries.push(row);
    saveDb();
    touchShopRealtimeTick(shop.id, 'queue');
    return { ...row };
  }

  const auth = {
    async getSession() {
      return { data: { session }, error: null };
    },
    async getUser() {
      return { data: { user: session?.user || null }, error: null };
    },
    async signUp({ email, password, options: signUpOptions } = {}) {
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail || !password || String(password).length < 6) {
        return {
          data: { user: null, session: null },
          error: new Error('Informe um e-mail válido e senha com no mínimo 6 caracteres.'),
        };
      }
      if (db.users.some((u) => u.email === cleanEmail)) {
        return {
          data: { user: null, session: null },
          error: new Error('Este e-mail já está cadastrado.'),
        };
      }
      const user = {
        id: makeUuid(),
        email: cleanEmail,
        user_metadata:
          signUpOptions?.data && typeof signUpOptions.data === 'object'
            ? { ...signUpOptions.data }
            : {},
      };
      db.users.push({ ...user, password: String(password) });
      saveDb();

      const nextSession = {
        access_token: `sandbox-jwt-${user.id}`,
        refresh_token: `sandbox-refresh-${user.id}`,
        expires_at: Math.floor(Date.now() / 1000) + 86_400,
        user,
      };
      saveSession(nextSession, 'SIGNED_IN');
      return { data: { user, session: nextSession }, error: null };
    },
    async signInWithPassword({ email, password }) {
      const cleanEmail = String(email || '').trim().toLowerCase();
      const found = db.users.find(
        (u) => u.email === cleanEmail && u.password === String(password)
      );
      if (!found) {
        return {
          data: { user: null, session: null },
          error: new Error('E-mail ou senha inválidos.'),
        };
      }
      const user = {
        id: found.id,
        email: found.email,
        user_metadata: { ...(found.user_metadata || {}) },
      };
      const nextSession = {
        access_token: `sandbox-jwt-${user.id}`,
        refresh_token: `sandbox-refresh-${user.id}`,
        expires_at: Math.floor(Date.now() / 1000) + 86_400,
        user,
      };
      saveSession(nextSession, 'SIGNED_IN');
      return { data: { user, session: nextSession }, error: null };
    },
    async resetPasswordForEmail(email) {
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail) {
        return { data: null, error: new Error('Informe seu e-mail para recuperar a senha.') };
      }
      return { data: { sandboxSimulated: true }, error: null };
    },
    async updateUser(attributes = {}) {
      if (!session?.user?.id) {
        return { data: { user: null }, error: new Error('Sessão expirada.') };
      }
      const dbUser = db.users.find((u) => u.id === session.user.id);
      if (!dbUser) {
        return { data: { user: null }, error: new Error('Usuário não encontrado.') };
      }
      if (attributes.password !== undefined) {
        if (String(attributes.password).length < 6) {
          return {
            data: { user: null },
            error: new Error('A nova senha deve ter no mínimo 6 caracteres.'),
          };
        }
        dbUser.password = String(attributes.password);
      }
      if (attributes.data && typeof attributes.data === 'object') {
        dbUser.user_metadata = { ...(dbUser.user_metadata || {}), ...attributes.data };
      }
      saveDb();
      const updatedUser = {
        id: dbUser.id,
        email: dbUser.email,
        user_metadata: { ...(dbUser.user_metadata || {}) },
      };
      const nextSession = { ...session, user: updatedUser };
      saveSession(nextSession, 'USER_UPDATED');
      return { data: { user: updatedUser }, error: null };
    },
    async handleAuthCallbackFromUrl(
      rawHref = typeof window !== 'undefined' ? window.location?.href : ''
    ) {
      if (!rawHref) return { data: { type: null, session: null }, error: null };
      const parsed = parseAuthParamsFromUrl(rawHref);
      if (!parsed || !parsed.hasAuthArtifacts) {
        return { data: { type: null, session: null }, error: null };
      }
      stripAuthArtifactsFromBrowserUrl(parsed.url);
      if (parsed.errorMsg) {
        return { data: { type: parsed.type, session: null }, error: new Error(parsed.errorMsg) };
      }
      if (parsed.type === 'recovery' && session) {
        saveSession(session, 'PASSWORD_RECOVERY');
        return { data: { type: 'recovery', session }, error: null };
      }
      return { data: { type: parsed.type, session }, error: null };
    },
    async signOut() {
      saveSession(null, 'SIGNED_OUT');
      return { error: null };
    },
    onAuthStateChange(callback) {
      authListeners.add(callback);
      return {
        data: {
          subscription: {
            unsubscribe: () => authListeners.delete(callback),
          },
        },
      };
    },
  };

  async function rpc(fnName, args = {}) {
    try {
      if (fnName === 'get_public_shop_bundle') {
        const cleanSlug = String(args?.p_slug || '')
          .trim()
          .toLowerCase();
        if (!cleanSlug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleanSlug)) {
          return { data: null, error: null };
        }
        const shop = db.barbershops.find((b) => b.slug === cleanSlug);
        if (!shop) {
          return { data: null, error: null };
        }
        const available = isSubscriptionActive(shop);
        if (!available) {
          return {
            data: {
              shop: {
                id: shop.id,
                slug: shop.slug,
                name: shop.name,
                is_available: false,
              },
              services: [],
              products: [],
              queue: [],
            },
            error: null,
          };
        }

        const services = db.services
          .filter((s) => s.barbershop_id === shop.id)
          .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
          .map((s) => ({
            id: s.id,
            barbershop_id: s.barbershop_id,
            name: s.name,
            category: s.category,
            price: s.price,
            duration_min: s.duration_min,
            description: s.description,
          }));

        const products = shop.show_products_tab
          ? db.products
              .filter((p) => p.barbershop_id === shop.id)
              .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
              .map((p) => ({
                id: p.id,
                barbershop_id: p.barbershop_id,
                name: p.name,
                category: p.category,
                price: p.price,
                stock: p.stock,
                description: p.description,
              }))
          : [];

        const queue = db.queue_entries
          .filter(
            (q) =>
              q.barbershop_id === shop.id &&
              (q.status === 'waiting' || q.status === 'in_service')
          )
          .sort((a, b) => String(a.joined_at).localeCompare(String(b.joined_at)))
          .map((q) => ({
            id: q.id,
            barbershop_id: q.barbershop_id,
            client_name: q.client_name,
            service_id: q.service_id,
            status: q.status,
            joined_at: q.joined_at,
            started_at: q.started_at,
            service_name_snapshot: q.service_name_snapshot,
            service_price_snapshot: q.service_price_snapshot,
            service_duration_snapshot: q.service_duration_snapshot,
          }));

        return {
          data: {
            shop: {
              id: shop.id,
              slug: shop.slug,
              name: shop.name,
              slogan: shop.slogan,
              address: shop.address,
              phone: shop.phone,
              hours: shop.hours,
              barbers_count: shop.barbers_count,
              is_open: shop.is_open,
              theme_id: shop.theme_id,
              show_products_tab: shop.show_products_tab,
              logo_url: shop.logo_url,
              is_available: true,
            },
            services,
            products,
            queue,
          },
          error: null,
        };
      }

      if (fnName === 'join_public_queue') {
        const cleanSlug = String(args?.p_slug || '')
          .trim()
          .toLowerCase();
        const barbershopId = args?.p_barbershop_id || null;
        if (!cleanSlug && !barbershopId) {
          throw new Error('Barbearia não informada para entrada na fila.');
        }

        const shop = db.barbershops.find((b) => {
          if (cleanSlug && barbershopId) return b.slug === cleanSlug && b.id === barbershopId;
          if (cleanSlug) return b.slug === cleanSlug;
          return b.id === barbershopId;
        });

        if (!shop) {
          throw new Error('Barbearia não encontrada.');
        }
        if (!isSubscriptionActive(shop)) {
          throw new Error('Esta barbearia está temporariamente indisponível para entradas online.');
        }
        if (!shop.is_open) {
          throw new Error('A fila desta barbearia está fechada no momento.');
        }

        const inserted = insertValidatedQueueEntry({
          shop,
          clientName: args?.p_client_name,
          serviceId: args?.p_service_id,
          note: args?.p_note ?? '',
        });

        return {
          data: {
            id: inserted.id,
            barbershop_id: inserted.barbershop_id,
            client_name: inserted.client_name,
            service_id: inserted.service_id,
            status: inserted.status,
            joined_at: inserted.joined_at,
            service_name_snapshot: inserted.service_name_snapshot,
            service_price_snapshot: inserted.service_price_snapshot,
            service_duration_snapshot: inserted.service_duration_snapshot,
          },
          error: null,
        };
      }

      return { data: null, error: new Error(`RPC desconhecida: ${fnName}`) };
    } catch (err) {
      return { data: null, error: err };
    }
  }

  function from(table) {
    let op = 'SELECT';
    let payload = null;
    const predicates = [];
    let orderSpec = null;
    let limitCount = null;
    let isSingle = false;
    let isMaybeSingle = false;

    const matchesFilters = (row) => predicates.every((fn) => fn(row));

    const builder = {
      select() {
        return builder;
      },
      insert(values) {
        op = 'INSERT';
        payload = values;
        return builder;
      },
      update(values) {
        op = 'UPDATE';
        payload = values;
        return builder;
      },
      delete() {
        op = 'DELETE';
        return builder;
      },
      eq(col, val) {
        predicates.push((r) => r[col] === val);
        return builder;
      },
      in(col, vals) {
        const set = new Set(vals || []);
        predicates.push((r) => set.has(r[col]));
        return builder;
      },
      gte(col, val) {
        predicates.push((r) => String(r[col] ?? '') >= String(val));
        return builder;
      },
      order(col, { ascending = true } = {}) {
        orderSpec = { col, ascending };
        return builder;
      },
      limit(n) {
        limitCount = Number(n);
        return builder;
      },
      single() {
        isSingle = true;
        return builder;
      },
      maybeSingle() {
        isMaybeSingle = true;
        return builder;
      },
      async execute() {
        try {
          if (table === 'stripe_events') {
            throw new Error('Permissão negada: tabela restrita ao service_role (RLS).');
          }

          const tableArr = db[table];
          if (!Array.isArray(tableArr)) {
            throw new Error(`Tabela desconhecida: ${table}`);
          }

          const uid = session?.user?.id || null;

          if (op === 'SELECT') {
            let rows = tableArr.filter((row) => {
              // V-03: Only shop_realtime_ticks has public SELECT; relational tables are owner-only
              if (table === 'shop_realtime_ticks') {
                return matchesFilters(row);
              }
              if (!uid) return false;
              if (table === 'barbershops') {
                if (row.owner_id !== uid) return false;
              } else {
                const shop = findShop(row.barbershop_id);
                if (!shop || shop.owner_id !== uid) return false;
              }
              return matchesFilters(row);
            });

            if (orderSpec) {
              const { col, ascending } = orderSpec;
              rows = [...rows].sort((a, b) => {
                if (a[col] === b[col]) return 0;
                return (a[col] > b[col] ? 1 : -1) * (ascending ? 1 : -1);
              });
            }
            if (limitCount !== null) {
              rows = rows.slice(0, limitCount);
            }
            const cloned = rows.map((r) => ({ ...r }));
            if (isSingle) {
              if (cloned.length === 0) {
                return { data: null, error: new Error('Registro não encontrado.') };
              }
              return { data: cloned[0], error: null };
            }
            if (isMaybeSingle) {
              return { data: cloned[0] ?? null, error: null };
            }
            return { data: cloned, error: null };
          }

          if (op === 'INSERT') {
            if (table === 'shop_realtime_ticks') {
              throw new Error('Permissão negada em shop_realtime_ticks (RLS).');
            }
            const items = Array.isArray(payload) ? payload : [payload];
            const inserted = [];

            for (const raw of items) {
              if (table === 'barbershops') {
                if (!uid || raw.owner_id !== uid) {
                  throw new Error('RLS: owner_id deve corresponder ao usuário autenticado.');
                }
                for (const col of PROTECTED_BILLING_COLUMNS) {
                  if (
                    raw[col] !== undefined &&
                    raw[col] !== null &&
                    !(col === 'subscription_status' && raw[col] === 'inactive')
                  ) {
                    throw new Error(
                      'Colunas de assinatura/cobrança só podem ser definidas pelo servidor.'
                    );
                  }
                }
                validateBarbershopFields(raw);
                if (db.barbershops.some((b) => b.slug === raw.slug)) {
                  const dupErr = new Error('Este slug de barbearia já está em uso.');
                  dupErr.code = '23505';
                  throw dupErr;
                }
                const row = {
                  id: raw.id || makeUuid(),
                  owner_id: uid,
                  slug: raw.slug,
                  name: raw.name,
                  slogan: raw.slogan ?? '',
                  address: raw.address ?? '',
                  phone: raw.phone ?? '',
                  hours: raw.hours ?? 'Ter a Sáb · 09h às 20h',
                  barbers_count: Number(raw.barbers_count) || 2,
                  is_open: raw.is_open ?? true,
                  theme_id: raw.theme_id ?? 'amber',
                  show_products_tab: raw.show_products_tab ?? true,
                  logo_url: raw.logo_url ?? null,
                  stripe_customer_id: null,
                  stripe_subscription_id: null,
                  subscription_status: 'inactive',
                  subscription_plan: null,
                  current_period_end: null,
                  created_at: new Date().toISOString(),
                };
                db.barbershops.push(row);

                // Trigger seed_default_barbershop_catalog equivalent
                db.services.push(
                  {
                    id: makeUuid(),
                    barbershop_id: row.id,
                    name: 'Corte Clássico / Degradê',
                    category: 'Cabelo',
                    price: 55,
                    duration_min: 35,
                    description: 'Corte na tesoura ou máquina com acabamento na navalha.',
                    created_at: new Date().toISOString(),
                  },
                  {
                    id: makeUuid(),
                    barbershop_id: row.id,
                    name: 'Barba Completa na Toalha Quente',
                    category: 'Barba',
                    price: 45,
                    duration_min: 25,
                    description: 'Modelagem com vapor de toalha quente, navalha e balm.',
                    created_at: new Date().toISOString(),
                  }
                );
                db.products.push({
                  id: makeUuid(),
                  barbershop_id: row.id,
                  name: 'Pomada Matte Efeito Seco 85g',
                  category: 'Finalizadores',
                  price: 58,
                  stock: 'in_stock',
                  description: 'Fixação alta sem brilho para textura natural o dia todo.',
                  created_at: new Date().toISOString(),
                });

                inserted.push({ ...row });
                touchShopRealtimeTick(row.id, 'barbershops');
              } else if (table === 'services' || table === 'products') {
                checkOwnerAndSub(raw.barbershop_id, true);
                validateCatalogDescription(raw);
                const row = {
                  id: raw.id || makeUuid(),
                  ...raw,
                  created_at: new Date().toISOString(),
                };
                tableArr.push(row);
                inserted.push({ ...row });
                touchShopRealtimeTick(raw.barbershop_id, table);
              } else if (table === 'queue_entries') {
                // Direct table insert restricted to authenticated owner (public goes via join_public_queue RPC)
                const shop = checkOwnerAndSub(raw.barbershop_id, true);
                const row = insertValidatedQueueEntry({
                  shop,
                  clientName: raw.client_name,
                  serviceId: raw.service_id,
                  note: raw.note ?? '',
                });
                inserted.push(row);
              }
            }

            saveDb();
            if (isSingle || isMaybeSingle) return { data: inserted[0] ?? null, error: null };
            return { data: inserted, error: null };
          }

          if (op === 'UPDATE') {
            if (table === 'shop_realtime_ticks') {
              throw new Error('Permissão negada em shop_realtime_ticks (RLS).');
            }
            const updated = [];
            for (const row of tableArr) {
              if (!matchesFilters(row)) continue;

              if (table === 'barbershops') {
                checkOwnerAndSub(row.id, true);
                if (payload.owner_id !== undefined && payload.owner_id !== row.owner_id) {
                  throw new Error('Não é permitido transferir owner_id pelo cliente.');
                }
                for (const col of PROTECTED_BILLING_COLUMNS) {
                  if (payload[col] !== undefined && payload[col] !== row[col]) {
                    throw new Error(
                      'Colunas de assinatura/cobrança só podem ser atualizadas via Webhook autenticado no backend.'
                    );
                  }
                }
                validateBarbershopFields(payload);
                Object.assign(row, payload);
                updated.push({ ...row });
                touchShopRealtimeTick(row.id, 'barbershops');
              } else if (table === 'services' || table === 'products') {
                checkOwnerAndSub(row.barbershop_id, true);
                validateCatalogDescription(payload);
                Object.assign(row, payload);
                updated.push({ ...row });
                touchShopRealtimeTick(row.barbershop_id, table);
              } else if (table === 'queue_entries') {
                checkOwnerAndSub(row.barbershop_id, true);
                // V-10: Enforce guard_queue_entry_update immutability & state machine
                const immutableCols = [
                  'id',
                  'barbershop_id',
                  'client_name',
                  'service_id',
                  'note',
                  'joined_at',
                  'service_name_snapshot',
                  'service_price_snapshot',
                  'service_duration_snapshot',
                ];
                for (const col of immutableCols) {
                  if (payload[col] !== undefined && payload[col] !== row[col]) {
                    throw new Error(
                      'Campos de identificação, horário de chegada e snapshot da fila são imutáveis.'
                    );
                  }
                }
                if (row.status === 'completed' || row.status === 'removed') {
                  throw new Error('Atendimento já finalizado não pode ser alterado.');
                }
                const nextStatus = payload.status;
                const nowIso = new Date().toISOString();
                if (row.status === 'waiting' && nextStatus === 'in_service') {
                  row.status = 'in_service';
                  row.started_at = nowIso;
                  row.completed_at = null;
                } else if (row.status === 'waiting' && nextStatus === 'removed') {
                  row.status = 'removed';
                  row.started_at = null;
                  row.completed_at = nowIso;
                } else if (
                  row.status === 'in_service' &&
                  (nextStatus === 'completed' || nextStatus === 'removed')
                ) {
                  row.status = nextStatus;
                  row.started_at = row.started_at || nowIso;
                  row.completed_at = nowIso;
                } else {
                  throw new Error(
                    `Transição de status inválida na fila (${row.status} -> ${nextStatus}).`
                  );
                }
                updated.push({ ...row });
                touchShopRealtimeTick(row.barbershop_id, 'queue');
              }
            }

            if (updated.length === 0 && isSingle) {
              return {
                data: null,
                error: new Error('Nenhum registro permitido para atualização (RLS).'),
              };
            }

            saveDb();
            if (isSingle || isMaybeSingle) return { data: updated[0] ?? null, error: null };
            return { data: updated, error: null };
          }

          if (op === 'DELETE') {
            if (table === 'barbershops' || table === 'shop_realtime_ticks') {
              // V-10: barbershops_delete_owner policy removed
              if (isSingle) {
                return {
                  data: null,
                  error: new Error('Exclusão direta de barbearia bloqueada pela política RLS.'),
                };
              }
              return { data: [], error: null };
            }

            const removed = [];
            for (let i = tableArr.length - 1; i >= 0; i -= 1) {
              const row = tableArr[i];
              if (!matchesFilters(row)) continue;
              checkOwnerAndSub(row.barbershop_id, true);
              tableArr.splice(i, 1);

              if (table === 'services') {
                // Mirror ON DELETE SET NULL on queue_entries.service_id while keeping snapshots intact (B-01)
                for (const q of db.queue_entries) {
                  if (q.service_id === row.id) {
                    q.service_id = null;
                  }
                }
              }

              removed.push({ ...row });
              touchShopRealtimeTick(
                row.barbershop_id,
                table === 'queue_entries' ? 'queue' : table
              );
            }
            saveDb();
            if (isSingle && removed.length === 0) {
              return { data: null, error: new Error('Nenhum registro permitido para exclusão.') };
            }
            if (isSingle || isMaybeSingle) return { data: removed[0] ?? null, error: null };
            return { data: removed, error: null };
          }

          return { data: null, error: null };
        } catch (err) {
          return { data: null, error: err };
        }
      },
      then(onFulfilled, onRejected) {
        return builder.execute().then(onFulfilled, onRejected);
      },
    };

    return builder;
  }

  const storage = {
    from(bucket) {
      return {
        async upload(objectPath, blob) {
          if (bucket !== 'shop-logos') {
            return { data: null, error: new Error('Bucket inválido.') };
          }
          const folderShopId = String(objectPath || '').split('/')[0];
          try {
            checkOwnerAndSub(folderShopId, true);
          } catch (err) {
            return { data: null, error: err };
          }

          // Canonical Supabase Storage public URL matching barbershops_logo_url_safe_check (V-09)
          const canonicalUrl = `https://sandbox.supabase.co/storage/v1/object/public/shop-logos/${encodeObjectPath(
            objectPath
          )}`;
          db.logos[objectPath] = {
            publicUrl: canonicalUrl,
            size: typeof blob === 'string' ? blob.length : Number(blob?.size || 0),
          };
          saveDb();
          return { data: { path: objectPath }, error: null };
        },
        async list() {
          // V-09: shop_logos_select_public dropped — anonymous/client bucket listing is blocked
          return {
            data: null,
            error: new Error('Listagem pública do bucket shop-logos desabilitada (RLS).'),
          };
        },
        async remove(paths = []) {
          for (const p of paths) {
            const folderShopId = String(p || '').split('/')[0];
            try {
              checkOwnerAndSub(folderShopId, false);
              delete db.logos[p];
            } catch (err) {
              return { data: null, error: err };
            }
          }
          saveDb();
          return { data: paths, error: null };
        },
        getPublicUrl(objectPath) {
          const entry = db.logos[objectPath];
          const url =
            entry?.publicUrl ||
            `https://sandbox.supabase.co/storage/v1/object/public/shop-logos/${encodeObjectPath(
              objectPath
            )}`;
          return {
            data: {
              publicUrl: url,
            },
          };
        },
      };
    },
  };

  const functions = {
    async invoke(fnName, { body } = {}) {
      const uid = session?.user?.id;
      if (!uid) {
        return { data: null, error: new Error('Autenticação obrigatória.') };
      }
      const shop = db.barbershops.find((b) => b.owner_id === uid);
      if (!shop) {
        return { data: null, error: new Error('Barbearia não encontrada.') };
      }

      if (fnName === 'create-checkout-session') {
        if (body?.plan !== 'monthly' && body?.plan !== 'yearly') {
          return { data: null, error: new Error('Plano inválido. Escolha "monthly" ou "yearly".') };
        }
        if (isSubscriptionActive(shop)) {
          const err = new Error(
            'Sua barbearia já possui uma assinatura ativa. Use o Stripe Customer Portal para gerenciar ou trocar de plano.'
          );
          err.status = 409;
          return { data: null, error: err };
        }

        const plan = body.plan;
        const periodDays = plan === 'yearly' ? 365 : 30;
        shop.stripe_customer_id = shop.stripe_customer_id || `cus_sandbox_${shop.id.slice(0, 8)}`;
        shop.stripe_subscription_id = `sub_sandbox_${shop.id.slice(0, 8)}`;
        shop.subscription_status = 'active';
        shop.subscription_plan = plan;
        shop.current_period_end = new Date(Date.now() + periodDays * 86_400_000).toISOString();
        saveDb();
        touchShopRealtimeTick(shop.id, 'barbershops');

        const base = body?.returnUrl || resolveSiteUrl('/');
        const redirect = new URL(base);
        redirect.searchParams.set('checkout', 'success');
        return { data: { url: redirect.toString(), sandboxSimulated: true }, error: null };
      }

      if (fnName === 'create-portal-session') {
        if (!shop.stripe_customer_id) {
          return { data: null, error: new Error('Nenhuma assinatura vinculada ainda.') };
        }
        const base = body?.returnUrl || resolveSiteUrl('/');
        const redirect = new URL(base);
        redirect.searchParams.set('portal', 'sandbox');
        return { data: { url: redirect.toString(), sandboxSimulated: true }, error: null };
      }

      return { data: null, error: new Error(`Edge Function desconhecida: ${fnName}`) };
    },
  };

  function channel(name) {
    const listeners = [];
    let statusListener = null;
    const ch = {
      name,
      on(type, cfg, cb) {
        if (type === 'postgres_changes') {
          listeners.push({ cfg, cb });
        }
        return ch;
      },
      updateToken() {
        return ch;
      },
      subscribe(statusCb) {
        statusListener = statusCb || null;
        localChannels.add(ch);
        statusCb?.('SUBSCRIBED');
        return ch;
      },
      unsubscribe() {
        localChannels.delete(ch);
      },
      _emitStatus(status) {
        statusListener?.(status);
      },
      _dispatch(change) {
        for (const { cfg, cb } of listeners) {
          if (cfg.table && cfg.table !== change.table) continue;
          if (cfg.filter) {
            const [col, rhs] = cfg.filter.split('=');
            const val = rhs?.startsWith('eq.') ? rhs.slice(3) : rhs;
            const row = change.new || change.old;
            if (row && String(row[col]) !== String(val)) continue;
          }
          cb(change);
        }
      },
    };
    return ch;
  }

  function removeChannel(ch) {
    ch?.unsubscribe?.();
  }

  // Server-only helper for tests simulating Stripe webhook updates
  function _serviceRoleUpdateSubscription(shopId, fields) {
    const shop = findShop(shopId);
    if (!shop) throw new Error('Barbershop not found');
    Object.assign(shop, fields);
    saveDb();
    touchShopRealtimeTick(shopId, 'barbershops');
    return { ...shop };
  }

  // Test helper simulating Realtime socket drop and recovery (RF15)
  function _simulateRealtimeStatus(status) {
    for (const ch of localChannels) {
      ch._emitStatus?.(status);
    }
  }

  return {
    auth,
    rpc,
    from,
    storage,
    functions,
    channel,
    removeChannel,
    isSandbox: true,
    _serviceRoleUpdateSubscription,
    _simulateRealtimeStatus,
  };
}

let cachedClient = null;
let cachedClientIsSandbox = null;

export function getSupabaseClient({ allowSandbox = false } = {}) {
  if (cachedClient && cachedClientIsSandbox === Boolean(allowSandbox)) {
    return cachedClient;
  }

  if (allowSandbox) {
    cachedClient = createSandboxSupabaseClient({ persistToBrowser: true });
    cachedClientIsSandbox = true;
    return cachedClient;
  }

  const cfg = getSupabaseConfig();
  if (isSupabaseConfigured(cfg)) {
    if (
      typeof window !== 'undefined' &&
      window.supabase &&
      typeof window.supabase.createClient === 'function'
    ) {
      cachedClient = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
      cachedClient.isSandbox = false;
      cachedClientIsSandbox = false;
      return cachedClient;
    }

    cachedClient = createNativeSupabaseClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
    cachedClientIsSandbox = false;
    return cachedClient;
  }

  return null;
}

export function resetSupabaseClientCache() {
  cachedClient = null;
  cachedClientIsSandbox = null;
}
