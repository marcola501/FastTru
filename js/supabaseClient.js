import { isSubscriptionActive } from './billing.js';
import { getSupabaseConfig, isSupabaseConfigured, resolveSiteUrl } from './config.js';
import { createDefaultState } from './constants.js';
import { slugify } from './queueAlgorithm.js';

const AUTH_STORAGE_KEY = 'sb-barberqueue-auth-session-v2';
const SANDBOX_DB_KEY = 'sb-barberqueue-sandbox-db-v2';
const SANDBOX_AUTH_KEY = 'sb-barberqueue-sandbox-auth-v2';

const PROTECTED_BILLING_COLUMNS = [
  'stripe_customer_id',
  'subscription_status',
  'subscription_plan',
  'current_period_end',
];

function encodeObjectPath(objectPath) {
  return String(objectPath || '')
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function readJsonStorage(key) {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    }
  } catch {
    return null;
  }
  return null;
}

function writeJsonStorage(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      if (value === null || value === undefined) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, JSON.stringify(value));
      }
    }
  } catch {
    // Ignore storage unavailability
  }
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

/**
 * Built-in zero-CDN Supabase client speaking standard Supabase GoTrue,
 * PostgREST, Storage, Edge Functions, and Realtime Phoenix WebSocket protocols.
 */
export function createNativeSupabaseClient(supabaseUrl, supabaseAnonKey, options = {}) {
  const baseUrl = String(supabaseUrl || '').replace(/\/+$/, '');
  const anonKey = String(supabaseAnonKey || '').trim();
  const fetchImpl = options.fetch || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);

  let currentSession = readJsonStorage(AUTH_STORAGE_KEY);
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

  function persistSession(session, eventName) {
    currentSession = session || null;
    writeJsonStorage(AUTH_STORAGE_KEY, currentSession);
    if (eventName) {
      notifyAuth(eventName, currentSession);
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

    try {
      const res = await fetchImpl(`${baseUrl}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: {
          apikey: anonKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ refresh_token: currentSession.refresh_token }),
      });
      if (!res.ok) {
        persistSession(null, 'SIGNED_OUT');
        return null;
      }
      const data = await res.json();
      const refreshed = {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: data.expires_at || Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
        user: data.user || currentSession.user,
      };
      persistSession(refreshed, 'TOKEN_REFRESHED');
      return refreshed;
    } catch {
      return currentSession;
    }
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
          return { data: { user: null }, error: new Error('Sessão expirada.') };
        }
        const user = await res.json();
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
        const res = await fetchImpl(signupUrl, {
          method: 'POST',
          headers: {
            apikey: anonKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email, password }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          return {
            data: { user: null, session: null },
            error: new Error(payload.msg || payload.error_description || payload.message || 'Erro ao cadastrar conta.'),
          };
        }

        const session = payload.access_token
          ? {
              access_token: payload.access_token,
              refresh_token: payload.refresh_token,
              expires_at:
                payload.expires_at || Math.floor(Date.now() / 1000) + Number(payload.expires_in || 3600),
              user: payload.user,
            }
          : null;
        const user = payload.user || (payload.id ? payload : null);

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
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          return {
            data: { user: null, session: null },
            error: new Error(
              payload.error_description || payload.msg || payload.message || 'E-mail ou senha inválidos.'
            ),
          };
        }

        const session = {
          access_token: payload.access_token,
          refresh_token: payload.refresh_token,
          expires_at:
            payload.expires_at || Math.floor(Date.now() / 1000) + Number(payload.expires_in || 3600),
          user: payload.user,
        };
        persistSession(session, 'SIGNED_IN');
        return { data: { user: payload.user, session }, error: null };
      } catch (err) {
        return { data: { user: null, session: null }, error: err };
      }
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
        const list = Array.isArray(vals) ? vals.map((v) => `"${String(v).replace(/"/g, '\\"')}"`).join(',') : '';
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
          const res = await fetchImpl(`${baseUrl}/rest/v1/${encodeURIComponent(table)}?${params.toString()}`, {
            method,
            headers,
            body: bodyPayload !== undefined ? JSON.stringify(bodyPayload) : undefined,
          });

          const text = await res.text();
          const parsed = text ? JSON.parse(text) : null;

          if (!res.ok) {
            return {
              data: null,
              error: new Error(parsed?.message || parsed?.error || `Erro Postgres (${res.status})`),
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
            const parsed = await res.json().catch(() => ({}));
            if (!res.ok) {
              return {
                data: null,
                error: new Error(parsed?.message || parsed?.error || 'Falha no upload para o Supabase Storage.'),
              };
            }
            return { data: { path: objectPath, ...parsed }, error: null };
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
            const parsed = await res.json().catch(() => ({}));
            if (!res.ok) {
              return { data: null, error: new Error(parsed?.message || 'Erro ao remover arquivo do Storage.') };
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
        const parsed = await res.json().catch(() => ({}));
        if (!res.ok) {
          return {
            data: parsed,
            error: new Error(parsed?.error || parsed?.message || `Falha na Edge Function ${fnName}`),
          };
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
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let refCounter = 1;
    let closed = false;

    const topic = `realtime:${name}`;
    const wsBase = baseUrl.replace(/^http/i, 'ws');

    function clearTimers() {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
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

      subscribe(statusCallback) {
        if (typeof WebSocket === 'undefined') {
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
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }

          try {
            const socket = new WebSocket(
              `${wsBase}/realtime/v1/websocket?apikey=${encodeURIComponent(anonKey)}&vsn=1.0.0`
            );
            ws = socket;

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
                if (ws === socket && socket.readyState === WebSocket.OPEN) {
                  socket.send(
                    JSON.stringify({
                      topic: 'phoenix',
                      event: 'heartbeat',
                      payload: {},
                      ref: String(refCounter++),
                    })
                  );
                }
              }, 25_000);
            });

            socket.addEventListener('message', (evt) => {
              try {
                const msg = JSON.parse(String(evt.data));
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
              if (heartbeatTimer) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = null;
              }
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
    from,
    storage,
    functions,
    channel,
    removeChannel,
    isSandbox: false,
  };
}

/**
 * In-memory / local sandbox Supabase emulator used ONLY in automated tests
 * or when explicitly requested via `?sandbox=1` while real Supabase URL is unconfigured.
 * Enforces the exact same RLS & billing protection rules as 0001_barberqueue_schema.sql.
 */
export function createSandboxSupabaseClient({ persistToBrowser = false, initialDb = null } = {}) {
  const createSeedDb = () => {
    const seed = createDefaultState(Date.now());
    const ownerId = 'owner-demo-0001';
    const shopId = 'shop-demo-0001';
    const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString();

    const services = seed.services.map((s, index) => ({
      id: `srv-demo-${index + 1}`,
      barbershop_id: shopId,
      name: s.name,
      category: s.category,
      price: s.price,
      duration_min: s.durationMin,
      description: s.description,
      created_at: new Date().toISOString(),
    }));

    const products = seed.products.map((p, index) => ({
      id: `prd-demo-${index + 1}`,
      barbershop_id: shopId,
      name: p.name,
      category: p.category,
      price: p.price,
      stock: p.availability,
      description: p.description,
      created_at: new Date().toISOString(),
    }));

    const srvIdMap = new Map(seed.services.map((s, idx) => [s.id, services[idx].id]));
    const queue_entries = seed.queue.map((q, index) => ({
      id: `q-demo-${index + 1}`,
      barbershop_id: shopId,
      client_name: q.customerName,
      service_id: srvIdMap.get(q.serviceId) || services[0].id,
      note: q.notes || '',
      status: q.status,
      joined_at: new Date(q.joinedAt).toISOString(),
      started_at: q.startedAt ? new Date(q.startedAt).toISOString() : null,
      completed_at: null,
    }));

    return {
      users: [
        {
          id: ownerId,
          email: 'dono@barberqueue.demo',
          password: 'demo-password-123',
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
          subscription_status: 'active',
          subscription_plan: 'monthly',
          current_period_end: futureIso,
          created_at: new Date().toISOString(),
        },
      ],
      services,
      products,
      queue_entries,
      logos: {},
    };
  };

  let db =
    initialDb ||
    (persistToBrowser ? readJsonStorage(SANDBOX_DB_KEY) : null) ||
    createSeedDb();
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

    const dispatchToChannels = (msg) => {
      for (const ch of localChannels) {
        ch._dispatch(msg);
      }
    };

    dispatchToChannels(payload);
    bc?.postMessage(payload);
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

  const auth = {
    async getSession() {
      return { data: { session }, error: null };
    },
    async getUser() {
      return { data: { user: session?.user || null }, error: null };
    },
    async signUp({ email, password }) {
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
      const user = { id: makeUuid(), email: cleanEmail };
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
      const user = { id: found.id, email: found.email };
      const nextSession = {
        access_token: `sandbox-jwt-${user.id}`,
        refresh_token: `sandbox-refresh-${user.id}`,
        expires_at: Math.floor(Date.now() / 1000) + 86_400,
        user,
      };
      saveSession(nextSession, 'SIGNED_IN');
      return { data: { user, session: nextSession }, error: null };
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
          const tableArr = db[table];
          if (!Array.isArray(tableArr)) {
            throw new Error(`Tabela desconhecida: ${table}`);
          }

          const uid = session?.user?.id || null;

          if (op === 'SELECT') {
            let rows = tableArr.filter((row) => {
              if (table === 'queue_entries') {
                const isActive = row.status === 'waiting' || row.status === 'in_service';
                const shop = findShop(row.barbershop_id);
                const isOwner = Boolean(uid && shop && shop.owner_id === uid);
                if (!isActive && !isOwner) return false;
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
              if (cloned.length === 0) return { data: null, error: new Error('Registro não encontrado.') };
              return { data: cloned[0], error: null };
            }
            if (isMaybeSingle) {
              return { data: cloned[0] ?? null, error: null };
            }
            return { data: cloned, error: null };
          }

          if (op === 'INSERT') {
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
                    throw new Error('Colunas de assinatura/cobrança só podem ser definidas pelo servidor.');
                  }
                }
                if (db.barbershops.some((b) => b.slug === raw.slug)) {
                  throw new Error('Este slug de barbearia já está em uso.');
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
                emitRealtimeChange('barbershops', 'INSERT', row, null);
              } else if (table === 'services' || table === 'products') {
                checkOwnerAndSub(raw.barbershop_id, true);
                const row = {
                  id: raw.id || makeUuid(),
                  ...raw,
                  created_at: new Date().toISOString(),
                };
                tableArr.push(row);
                inserted.push({ ...row });
              } else if (table === 'queue_entries') {
                const shop = findShop(raw.barbershop_id);
                if (!shop || !shop.is_open || !isSubscriptionActive(shop)) {
                  throw new Error('RLS: fila fechada ou assinatura inativa para novas entradas.');
                }
                if ((raw.status && raw.status !== 'waiting') || raw.started_at || raw.completed_at) {
                  throw new Error('RLS: entrada pública só pode iniciar com status waiting.');
                }
                const serviceExists = db.services.some(
                  (s) => s.id === raw.service_id && s.barbershop_id === shop.id
                );
                if (!serviceExists) {
                  throw new Error('RLS: serviço inválido para esta barbearia.');
                }

                // RF14: Server-equivalent sanitization & length constraints (guard_queue_entry_insert)
                const cleanName = String(raw.client_name ?? '')
                  .replace(/[\u0000-\u001F\u007F<>]+/g, ' ')
                  .replace(/\s+/g, ' ')
                  .trim();
                const cleanNote = String(raw.note ?? '')
                  .replace(/[\u0000-\u001F\u007F<>]+/g, ' ')
                  .replace(/\s+/g, ' ')
                  .trim();

                if (cleanName.length < 2 || cleanName.length > 48) {
                  throw new Error('Informe um nome válido entre 2 e 48 caracteres.');
                }
                if (cleanNote.length > 80) {
                  throw new Error('A observação deve ter no máximo 80 caracteres.');
                }

                const joinedIso = raw.joined_at || new Date().toISOString();
                const nowMs = Date.parse(joinedIso) || Date.now();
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
                  id: raw.id || makeUuid(),
                  barbershop_id: shop.id,
                  client_name: cleanName,
                  service_id: raw.service_id,
                  note: cleanNote,
                  status: 'waiting',
                  joined_at: joinedIso,
                  started_at: null,
                  completed_at: null,
                };
                db.queue_entries.push(row);
                inserted.push({ ...row });
                emitRealtimeChange('queue_entries', 'INSERT', row, null);
              }
            }

            saveDb();
            if (isSingle || isMaybeSingle) return { data: inserted[0] ?? null, error: null };
            return { data: inserted, error: null };
          }

          if (op === 'UPDATE') {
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
              } else {
                checkOwnerAndSub(row.barbershop_id, true);
              }

              const prev = { ...row };
              Object.assign(row, payload);
              updated.push({ ...row });
              if (table === 'barbershops' || table === 'queue_entries') {
                emitRealtimeChange(table, 'UPDATE', row, prev);
              }
            }

            if (updated.length === 0 && isSingle) {
              return { data: null, error: new Error('Nenhum registro permitido para atualização (RLS).') };
            }

            saveDb();
            if (isSingle || isMaybeSingle) return { data: updated[0] ?? null, error: null };
            return { data: updated, error: null };
          }

          if (op === 'DELETE') {
            const removed = [];
            for (let i = tableArr.length - 1; i >= 0; i -= 1) {
              const row = tableArr[i];
              if (!matchesFilters(row)) continue;
              if (table === 'barbershops') {
                checkOwnerAndSub(row.id, false);
              } else {
                checkOwnerAndSub(row.barbershop_id, true);
              }
              tableArr.splice(i, 1);
              removed.push({ ...row });
              if (table === 'barbershops' || table === 'queue_entries') {
                emitRealtimeChange(table, 'DELETE', null, row);
              }
            }
            saveDb();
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

          let dataUrl = '';
          if (typeof blob === 'string') {
            dataUrl = blob;
          } else if (typeof FileReader !== 'undefined' && blob instanceof Blob) {
            dataUrl = await new Promise((resolve, reject) => {
              const r = new FileReader();
              r.onload = () => resolve(String(r.result));
              r.onerror = () => reject(new Error('Erro ao ler blob no sandbox.'));
              r.readAsDataURL(blob);
            });
          } else {
            dataUrl = `https://sandbox.storage.local/shop-logos/${encodeObjectPath(objectPath)}`;
          }

          db.logos[objectPath] = dataUrl;
          saveDb();
          return { data: { path: objectPath }, error: null };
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
          return {
            data: {
              publicUrl:
                db.logos[objectPath] ||
                `https://sandbox.storage.local/shop-logos/${encodeObjectPath(objectPath)}`,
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
        const plan = body?.plan === 'yearly' ? 'yearly' : 'monthly';
        const periodDays = plan === 'yearly' ? 365 : 30;
        const prev = { ...shop };
        shop.stripe_customer_id = shop.stripe_customer_id || `cus_sandbox_${shop.id.slice(0, 8)}`;
        shop.subscription_status = 'active';
        shop.subscription_plan = plan;
        shop.current_period_end = new Date(Date.now() + periodDays * 86_400_000).toISOString();
        saveDb();
        emitRealtimeChange('barbershops', 'UPDATE', shop, prev);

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
    const prev = { ...shop };
    Object.assign(shop, fields);
    saveDb();
    emitRealtimeChange('barbershops', 'UPDATE', shop, prev);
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

export function getSupabaseClient({ allowSandbox = false } = {}) {
  if (cachedClient) return cachedClient;

  const cfg = getSupabaseConfig();
  if (isSupabaseConfigured(cfg)) {
    if (
      typeof window !== 'undefined' &&
      window.supabase &&
      typeof window.supabase.createClient === 'function'
    ) {
      cachedClient = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
      cachedClient.isSandbox = false;
      return cachedClient;
    }

    cachedClient = createNativeSupabaseClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
    return cachedClient;
  }

  if (allowSandbox) {
    cachedClient = createSandboxSupabaseClient({ persistToBrowser: true });
    return cachedClient;
  }

  return null;
}

export function resetSupabaseClientCache() {
  cachedClient = null;
}
