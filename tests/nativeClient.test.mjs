import test from 'node:test';
import assert from 'node:assert/strict';

import { createNativeSupabaseClient } from '../js/supabaseClient.js';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

function makeJsonResponse(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

test('Native Client (V-06) — Single-flight refresh mutex deduplicates parallel expired JWT refreshes', async () => {
  const expiredSession = {
    access_token: 'expired-jwt-token',
    refresh_token: 'initial-refresh-token',
    expires_at: Math.floor(Date.now() / 1000) - 30,
    user: { id: 'owner-1', email: 'dono@barberqueue.app' },
  };
  const storage = createMemoryStorage({
    'sb-barberqueue-auth-session-v2': JSON.stringify(expiredSession),
  });

  let refreshCallCount = 0;
  const observedAuthHeaders = [];

  const mockFetch = async (url, init = {}) => {
    if (String(url).includes('/auth/v1/token?grant_type=refresh_token')) {
      refreshCallCount += 1;
      await new Promise((r) => setTimeout(r, 25));
      return makeJsonResponse({
        access_token: 'fresh-jwt-token-v2',
        refresh_token: 'rotated-refresh-token-v2',
        expires_in: 3600,
        user: expiredSession.user,
      });
    }

    observedAuthHeaders.push(init.headers?.Authorization);
    return makeJsonResponse([{ id: 'row-1' }], 200);
  };

  const client = createNativeSupabaseClient('https://demo.supabase.co', 'anon-key', {
    fetch: mockFetch,
    storage,
  });

  const results = await Promise.all([
    client.from('barbershops').select('*'),
    client.from('services').select('*'),
    client.from('products').select('*'),
    client.rpc('get_public_shop_bundle', { p_slug: 'navalha' }),
  ]);

  assert.equal(refreshCallCount, 1, '4 queries paralelas devem disparar exatamente 1 refresh');
  for (const res of results) {
    assert.equal(res.error, null);
  }
  assert.deepEqual(observedAuthHeaders, [
    'Bearer fresh-jwt-token-v2',
    'Bearer fresh-jwt-token-v2',
    'Bearer fresh-jwt-token-v2',
    'Bearer fresh-jwt-token-v2',
  ]);
});

test('Native Client (V-06) — getUser() HTTP 401 clears persisted session and emits SIGNED_OUT', async () => {
  const validFutureSession = {
    access_token: 'revoked-server-side-jwt',
    refresh_token: 'refresh-123',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: 'owner-1', email: 'dono@barberqueue.app' },
  };
  const storage = createMemoryStorage({
    'sb-barberqueue-auth-session-v2': JSON.stringify(validFutureSession),
  });

  const events = [];
  const client = createNativeSupabaseClient('https://demo.supabase.co', 'anon-key', {
    storage,
    fetch: async () => makeJsonResponse({ message: 'JWT revoked' }, 401),
  });

  client.auth.onAuthStateChange((evt) => events.push(evt));
  const res = await client.auth.getUser();

  assert.ok(res.error);
  assert.equal(res.data.user, null);
  assert.equal(storage.getItem('sb-barberqueue-auth-session-v2'), null);
  assert.deepEqual(events, ['SIGNED_OUT']);
});

test('Native Client (B-03) — HTML 502 Bad Gateway response does not throw JSON.parse SyntaxError', async () => {
  const html502 = '<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>';
  const client = createNativeSupabaseClient('https://demo.supabase.co', 'anon-key', {
    storage: createMemoryStorage(),
    fetch: async () => ({
      ok: false,
      status: 502,
      text: async () => html502,
    }),
  });

  const tableRes = await client.from('barbershops').select('*');
  assert.equal(tableRes.data, null);
  assert.ok(tableRes.error instanceof Error);
  assert.match(tableRes.error.message, /502/);

  const rpcRes = await client.rpc('get_public_shop_bundle', { p_slug: 'barbearia' });
  assert.equal(rpcRes.data, null);
  assert.ok(rpcRes.error instanceof Error);
  assert.match(rpcRes.error.message, /502/);
});

test('Native Client (V-06) — signUp metadata, resetPasswordForEmail, recovery URL callback and updateUser', async () => {
  const storage = createMemoryStorage();
  const capturedRequests = [];

  const client = createNativeSupabaseClient('https://demo.supabase.co', 'anon-key', {
    storage,
    fetch: async (url, init = {}) => {
      capturedRequests.push({
        url: String(url),
        method: init.method || 'GET',
        body: init.body ? JSON.parse(init.body) : null,
      });

      if (String(url).includes('/auth/v1/signup')) {
        return makeJsonResponse({ id: 'u-new', email: 'novo@barber.app' }, 200);
      }
      if (String(url).includes('/auth/v1/recover')) {
        return makeJsonResponse({}, 200);
      }
      if (String(url).endsWith('/auth/v1/user') && (!init.method || init.method === 'GET')) {
        return makeJsonResponse({
          id: 'u-rec',
          email: 'dono@barber.app',
          user_metadata: { shop_name: 'Barbearia Fênix' },
        });
      }
      if (String(url).endsWith('/auth/v1/user') && init.method === 'PUT') {
        return makeJsonResponse({
          id: 'u-rec',
          email: 'dono@barber.app',
          user_metadata: { shop_name: 'Barbearia Fênix' },
        });
      }
      return makeJsonResponse({});
    },
  });

  // 1. signUp forwards options.data.shop_name
  await client.auth.signUp({
    email: 'novo@barber.app',
    password: 'Password#123',
    options: { data: { shop_name: 'Barbearia Fênix' } },
  });
  assert.equal(capturedRequests[0].body.data.shop_name, 'Barbearia Fênix');

  // 2. resetPasswordForEmail calls /auth/v1/recover
  const recoverRes = await client.auth.resetPasswordForEmail('dono@barber.app', {
    redirectTo: 'https://barberqueue.web.app/',
  });
  assert.equal(recoverRes.error, null);
  assert.match(capturedRequests[1].url, /\/auth\/v1\/recover\?redirect_to=/);

  // 3. handleAuthCallbackFromUrl parses #type=recovery and emits PASSWORD_RECOVERY
  const authEvents = [];
  client.auth.onAuthStateChange((evt) => authEvents.push(evt));
  const cbRes = await client.auth.handleAuthCallbackFromUrl(
    'https://barberqueue.web.app/#access_token=rec-jwt-1&refresh_token=rec-ref-1&expires_in=3600&type=recovery'
  );
  assert.equal(cbRes.error, null);
  assert.equal(cbRes.data.type, 'recovery');
  assert.ok(authEvents.includes('PASSWORD_RECOVERY'));

  // 4. updateUser sets new password via PUT /auth/v1/user
  const updRes = await client.auth.updateUser({ password: 'NewStrongPassword#2026' });
  assert.equal(updRes.error, null);
  const putReq = capturedRequests.find((r) => r.method === 'PUT');
  assert.equal(putReq.body.password, 'NewStrongPassword#2026');
  assert.ok(authEvents.includes('USER_UPDATED'));
});

test('Native Client (B-03) — Zombie WebSocket without heartbeat phx_reply closes and triggers reconnect', async () => {
  const sockets = [];

  class MockWebSocket {
    static OPEN = 1;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = MockWebSocket.OPEN;
      this.listeners = new Map();
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => this._emit('open', {}));
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    send(raw) {
      const parsed = JSON.parse(raw);
      this.sent.push(parsed);
      if (parsed.event === 'phx_join') {
        queueMicrotask(() =>
          this._emit('message', {
            data: JSON.stringify({
              topic: parsed.topic,
              event: 'phx_reply',
              payload: { status: 'ok' },
              ref: parsed.ref,
            }),
          })
        );
      }
      // Intentionally do NOT reply to `heartbeat` frames to simulate a zombie half-open connection
    }

    close() {
      if (this.readyState === MockWebSocket.CLOSED) return;
      this.readyState = MockWebSocket.CLOSED;
      this._emit('close', {});
    }

    _emit(type, evt) {
      for (const fn of this.listeners.get(type) || []) {
        fn(evt);
      }
    }
  }

  const client = createNativeSupabaseClient('https://demo.supabase.co', 'anon-key', {
    storage: createMemoryStorage(),
    fetch: async () => makeJsonResponse({}),
    WebSocket: MockWebSocket,
    heartbeatIntervalMs: 30,
    heartbeatTimeoutMs: 25,
  });

  const statuses = [];
  const ch = client
    .channel('barberqueue-live-test')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'shop_realtime_ticks' }, () => {})
    .subscribe((st) => statuses.push(st));

  await new Promise((r) => setTimeout(r, 95));
  ch.unsubscribe();

  assert.ok(statuses.includes('SUBSCRIBED'), 'Deve iniciar SUBSCRIBED após phx_join');
  assert.ok(statuses.includes('TIMED_OUT'), 'Deve detectar timeout de heartbeat zumbi');
  assert.ok(statuses.includes('RECONNECTING'), 'Deve agendar reconexão automática após fechar socket zumbi');
  assert.equal(sockets[0].readyState, MockWebSocket.CLOSED);
});
