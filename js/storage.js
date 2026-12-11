import {
  ACCENT_PALETTE,
  CLIENT_TICKETS_KEY,
  PRODUCT_AVAILABILITY,
  PRODUCT_CATEGORIES,
  SERVICE_CATEGORIES,
  STORAGE_KEY,
  createDefaultState,
} from './constants.js';
import { getSupabaseConfig } from './config.js';
import { slugify } from './queueAlgorithm.js';

/**
 * Supabase Postgres + Storage repository layer (RF10 / RF12 / RNF07).
 *
 * Maps relational rows (`barbershops`, `services`, `products`, `queue_entries`)
 * to the clean domain model (`shop`, `services`, `products`, `queue`, `stats`)
 * while strictly omitting billing columns from all client writes.
 */

let memoryStateFallback = null;
let memoryTicketsFallback = [];

function isSupabaseBackend(backend) {
  return Boolean(backend && typeof backend === 'object' && typeof backend.from === 'function');
}

function resolveKeyValueBackend(storageBackend) {
  if (storageBackend !== undefined) return storageBackend;
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function getStartOfLocalDayIso(nowMs = Date.now()) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export function mapBarbershopRowToShop(row) {
  const defaults = createDefaultState().shop;
  if (!row || typeof row !== 'object') {
    return {
      ...defaults,
      id: null,
      ownerId: null,
      slug: slugify(defaults.name),
      logoUrl: null,
      stripeCustomerId: null,
      subscriptionStatus: 'inactive',
      subscriptionPlan: null,
      currentPeriodEnd: null,
    };
  }

  const theme = ACCENT_PALETTE[row.theme_id] ? row.theme_id : defaults.accentColor;
  const logoUrl = typeof row.logo_url === 'string' && row.logo_url.trim() ? row.logo_url.trim() : null;

  return {
    id: String(row.id || ''),
    ownerId: row.owner_id ? String(row.owner_id) : null,
    slug: typeof row.slug === 'string' && row.slug.trim() ? row.slug.trim() : slugify(row.name || defaults.name),
    name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : defaults.name,
    slogan: typeof row.slogan === 'string' ? row.slogan : '',
    address: typeof row.address === 'string' ? row.address : '',
    phone: typeof row.phone === 'string' ? row.phone : '',
    hours: typeof row.hours === 'string' ? row.hours : defaults.hours,
    barbersCount: Math.min(20, Math.max(1, Math.floor(Number(row.barbers_count) || defaults.barbersCount))),
    isOpen: typeof row.is_open === 'boolean' ? row.is_open : true,
    accentColor: theme,
    avatarDataUrl: logoUrl,
    logoUrl,
    showProducts: typeof row.show_products_tab === 'boolean' ? row.show_products_tab : true,
    stripeCustomerId: row.stripe_customer_id || null,
    subscriptionStatus: row.subscription_status || 'inactive',
    subscriptionPlan: row.subscription_plan || null,
    currentPeriodEnd: row.current_period_end || null,
  };
}

export function buildSafeShopUpdatePayload(shop) {
  // SECURITY (RNF07 / RNF09): Never include stripe_customer_id, subscription_status,
  // subscription_plan, current_period_end, or owner_id in client updates.
  const payload = {
    name: String(shop.name || '').trim() || 'Barbearia',
    slogan: String(shop.slogan ?? '').trim(),
    address: String(shop.address ?? '').trim(),
    phone: String(shop.phone ?? '').trim(),
    hours: String(shop.hours ?? '').trim(),
    barbers_count: Math.min(20, Math.max(1, Math.floor(Number(shop.barbersCount) || 1))),
    is_open: Boolean(shop.isOpen),
    theme_id: ACCENT_PALETTE[shop.accentColor] ? shop.accentColor : 'amber',
    show_products_tab: Boolean(shop.showProducts),
  };

  if (shop.slug) {
    payload.slug = slugify(shop.slug);
  }
  if (shop.logoUrl !== undefined || shop.avatarDataUrl !== undefined) {
    payload.logo_url = shop.logoUrl ?? shop.avatarDataUrl ?? null;
  }

  return payload;
}

export function mapRowsToAppState(
  { shopRow, serviceRows = [], productRows = [], queueRows = [] },
  nowMs = Date.now()
) {
  const shop = mapBarbershopRowToShop(shopRow);

  const services = (Array.isArray(serviceRows) ? serviceRows : []).map((s) => ({
    id: String(s.id),
    barbershopId: String(s.barbershop_id || shop.id || ''),
    name: String(s.name || 'Corte').trim(),
    category: SERVICE_CATEGORIES.includes(s.category) ? s.category : 'Cabelo',
    description: typeof s.description === 'string' ? s.description : '',
    price: Math.max(0, Number(s.price) || 0),
    durationMin: Math.max(1, Math.round(Number(s.duration_min) || 30)),
  }));

  const serviceById = new Map(services.map((s) => [s.id, s]));

  const products = (Array.isArray(productRows) ? productRows : []).map((p) => ({
    id: String(p.id),
    barbershopId: String(p.barbershop_id || shop.id || ''),
    name: String(p.name || 'Produto').trim(),
    category: PRODUCT_CATEGORIES.includes(p.category) ? p.category : 'Finalizadores',
    description: typeof p.description === 'string' ? p.description : '',
    price: Math.max(0, Number(p.price) || 0),
    availability: PRODUCT_AVAILABILITY[p.stock] ? p.stock : 'in_stock',
  }));

  const startOfDayMs = Date.parse(getStartOfLocalDayIso(nowMs));
  let completedToday = 0;
  let revenueToday = 0;
  const activeQueue = [];

  for (const q of Array.isArray(queueRows) ? queueRows : []) {
    const srv = q.service_id ? serviceById.get(String(q.service_id)) : null;
    const price = srv ? srv.price : 0;
    const durationMin = srv ? srv.durationMin : 30;
    const serviceName = srv ? srv.name : 'Corte';

    if (q.status === 'waiting' || q.status === 'in_service') {
      const joinedMs = q.joined_at ? Date.parse(String(q.joined_at)) : nowMs;
      const startedMs = q.started_at ? Date.parse(String(q.started_at)) : null;

      activeQueue.push({
        id: String(q.id),
        barbershopId: String(q.barbershop_id || shop.id || ''),
        customerName: String(q.client_name || 'Cliente').trim(),
        serviceId: q.service_id ? String(q.service_id) : '',
        serviceName,
        price,
        durationMin,
        notes: typeof q.note === 'string' ? q.note : '',
        status: q.status,
        joinedAt: Number.isFinite(joinedMs) ? joinedMs : nowMs,
        startedAt: q.status === 'in_service' && Number.isFinite(startedMs) ? startedMs : null,
      });
    } else if (q.status === 'completed') {
      const completedMs = q.completed_at ? Date.parse(String(q.completed_at)) : 0;
      if (completedMs >= startOfDayMs) {
        completedToday += 1;
        revenueToday += price;
      }
    }
  }

  return {
    shop,
    services,
    products,
    queue: activeQueue,
    stats: {
      completedToday,
      revenueToday,
    },
  };
}

export async function fetchBarbershopState(
  supabase,
  { slug = null, ownerId = null, barbershopId = null, includeTodayStats = false } = {}
) {
  let shopQuery = supabase.from('barbershops').select('*');
  if (barbershopId) {
    shopQuery = shopQuery.eq('id', barbershopId).maybeSingle();
  } else if (slug) {
    shopQuery = shopQuery.eq('slug', slug).maybeSingle();
  } else if (ownerId) {
    shopQuery = shopQuery.eq('owner_id', ownerId).maybeSingle();
  } else {
    shopQuery = shopQuery.order('created_at', { ascending: true }).limit(1).maybeSingle();
  }

  const { data: shopRow, error: shopError } = await shopQuery;
  if (shopError) {
    throw shopError;
  }
  if (!shopRow) {
    return null;
  }

  const shopId = shopRow.id;
  const startIso = getStartOfLocalDayIso();

  const activeQueuePromise = supabase
    .from('queue_entries')
    .select('*')
    .eq('barbershop_id', shopId)
    .in('status', ['waiting', 'in_service'])
    .order('joined_at', { ascending: true });

  const completedTodayPromise = includeTodayStats
    ? supabase
        .from('queue_entries')
        .select('*')
        .eq('barbershop_id', shopId)
        .eq('status', 'completed')
        .gte('completed_at', startIso)
    : Promise.resolve({ data: [], error: null });

  const [servicesRes, productsRes, activeQueueRes, completedQueueRes] = await Promise.all([
    supabase
      .from('services')
      .select('*')
      .eq('barbershop_id', shopId)
      .order('created_at', { ascending: true }),
    supabase
      .from('products')
      .select('*')
      .eq('barbershop_id', shopId)
      .order('created_at', { ascending: true }),
    activeQueuePromise,
    completedTodayPromise,
  ]);

  if (servicesRes.error) throw servicesRes.error;
  if (productsRes.error) throw productsRes.error;
  if (activeQueueRes.error) throw activeQueueRes.error;

  const combinedQueueRows = [
    ...(activeQueueRes.data || []),
    ...(!completedQueueRes.error && Array.isArray(completedQueueRes.data)
      ? completedQueueRes.data
      : []),
  ];

  return mapRowsToAppState({
    shopRow,
    serviceRows: servicesRes.data || [],
    productRows: productsRes.data || [],
    queueRows: combinedQueueRows,
  });
}

export async function createBarbershopForOwner(supabase, { ownerId, shopName }) {
  const cleanName = String(shopName || '').trim() || 'Minha Barbearia';
  const baseSlug = slugify(cleanName);

  const { data: existingSlug } = await supabase
    .from('barbershops')
    .select('id')
    .eq('slug', baseSlug)
    .maybeSingle();

  const finalSlug = existingSlug
    ? `${baseSlug}-${Math.random().toString(36).slice(2, 6)}`
    : baseSlug;

  const { data, error } = await supabase
    .from('barbershops')
    .insert({
      owner_id: ownerId,
      slug: finalSlug,
      name: cleanName,
      slogan: 'Corte preciso, conversa boa e fila transparente.',
      hours: 'Ter a Sáb · 09h às 20h',
      barbers_count: 2,
      is_open: true,
      theme_id: 'amber',
      show_products_tab: true,
    })
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function updateBarbershopInDb(supabase, barbershopId, shopPatch) {
  const safePayload = buildSafeShopUpdatePayload(shopPatch);
  const { data, error } = await supabase
    .from('barbershops')
    .update(safePayload)
    .eq('id', barbershopId)
    .select('*')
    .single();

  if (error) throw error;
  return mapBarbershopRowToShop(data);
}

export async function createServiceInDb(supabase, barbershopId, service) {
  const { data, error } = await supabase
    .from('services')
    .insert({
      barbershop_id: barbershopId,
      name: String(service.name || '').trim(),
      category: SERVICE_CATEGORIES.includes(service.category) ? service.category : 'Cabelo',
      price: Math.max(0, Number(service.price) || 0),
      duration_min: Math.max(5, Math.min(240, Math.round(Number(service.durationMin) || 30))),
      description: String(service.description || '').trim(),
    })
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function updateServiceInDb(supabase, serviceId, service) {
  const { data, error } = await supabase
    .from('services')
    .update({
      name: String(service.name || '').trim(),
      category: SERVICE_CATEGORIES.includes(service.category) ? service.category : 'Cabelo',
      price: Math.max(0, Number(service.price) || 0),
      duration_min: Math.max(5, Math.min(240, Math.round(Number(service.durationMin) || 30))),
      description: String(service.description || '').trim(),
    })
    .eq('id', serviceId)
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function deleteServiceInDb(supabase, serviceId) {
  const { error } = await supabase.from('services').delete().eq('id', serviceId);
  if (error) throw error;
}

export async function createProductInDb(supabase, barbershopId, product) {
  const { data, error } = await supabase
    .from('products')
    .insert({
      barbershop_id: barbershopId,
      name: String(product.name || '').trim(),
      category: PRODUCT_CATEGORIES.includes(product.category) ? product.category : 'Finalizadores',
      price: Math.max(0, Number(product.price) || 0),
      stock: PRODUCT_AVAILABILITY[product.availability] ? product.availability : 'in_stock',
      description: String(product.description || '').trim(),
    })
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function updateProductInDb(supabase, productId, product) {
  const { data, error } = await supabase
    .from('products')
    .update({
      name: String(product.name || '').trim(),
      category: PRODUCT_CATEGORIES.includes(product.category) ? product.category : 'Finalizadores',
      price: Math.max(0, Number(product.price) || 0),
      stock: PRODUCT_AVAILABILITY[product.availability] ? product.availability : 'in_stock',
      description: String(product.description || '').trim(),
    })
    .eq('id', productId)
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function deleteProductInDb(supabase, productId) {
  const { error } = await supabase.from('products').delete().eq('id', productId);
  if (error) throw error;
}

export function sanitizeQueueText(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F<>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function validateAndSanitizeQueueEntry({ customerName, notes }) {
  const cleanName = sanitizeQueueText(customerName);
  const cleanNotes = sanitizeQueueText(notes);

  if (cleanName.length < 2 || cleanName.length > 48) {
    throw new Error('Informe um nome válido entre 2 e 48 caracteres.');
  }
  if (cleanNotes.length > 80) {
    throw new Error('A observação deve ter no máximo 80 caracteres.');
  }

  return {
    clientName: cleanName,
    note: cleanNotes,
  };
}

export async function joinQueueInDb(supabase, { barbershopId, customerName, serviceId, notes }) {
  const { clientName, note } = validateAndSanitizeQueueEntry({ customerName, notes });

  const { data, error } = await supabase
    .from('queue_entries')
    .insert({
      barbershop_id: barbershopId,
      client_name: clientName,
      service_id: serviceId,
      note,
      status: 'waiting',
    })
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function callCustomerInDb(supabase, entryId) {
  const { data, error } = await supabase
    .from('queue_entries')
    .update({
      status: 'in_service',
      started_at: new Date().toISOString(),
    })
    .eq('id', entryId)
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function completeCustomerInDb(supabase, entryId) {
  const { data, error } = await supabase
    .from('queue_entries')
    .update({
      status: 'completed',
      completed_at: new Date().toISOString(),
    })
    .eq('id', entryId)
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function removeCustomerInDb(supabase, entryId) {
  const { data, error } = await supabase
    .from('queue_entries')
    .update({
      status: 'removed',
      completed_at: new Date().toISOString(),
    })
    .eq('id', entryId)
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function uploadShopLogoToStorage(supabase, barbershopId, blob) {
  const bucket = getSupabaseConfig().storageBucket || 'shop-logos';
  const objectPath = `${barbershopId}/logo-${Date.now()}.jpg`;

  const { error: uploadError } = await supabase.storage.from(bucket).upload(objectPath, blob, {
    contentType: 'image/jpeg',
    upsert: true,
  });

  if (uploadError) throw uploadError;

  const { data } = supabase.storage.from(bucket).getPublicUrl(objectPath);
  const publicUrl = data?.publicUrl;
  if (!publicUrl) {
    throw new Error('Não foi possível obter a URL pública do ícone enviado.');
  }

  const { error: updateError } = await supabase
    .from('barbershops')
    .update({ logo_url: publicUrl })
    .eq('id', barbershopId)
    .select('id')
    .single();

  if (updateError) throw updateError;
  return publicUrl;
}

export async function clearShopLogoInDb(supabase, barbershopId) {
  const { error } = await supabase
    .from('barbershops')
    .update({ logo_url: null })
    .eq('id', barbershopId)
    .select('id')
    .single();

  if (error) throw error;
}

// ---------------------------------------------------------------------------
// Unified loadState / saveState contract (supports Supabase async client +
// synchronous KeyValue mock adapter for Etapa 1 unit tests)
// ---------------------------------------------------------------------------

function normalizeLegacyState(raw) {
  const defaults = createDefaultState();
  if (!raw || typeof raw !== 'object') return defaults;

  const rawShop = raw.shop && typeof raw.shop === 'object' ? raw.shop : {};
  const shop = {
    name: typeof rawShop.name === 'string' && rawShop.name.trim() ? rawShop.name.trim() : defaults.shop.name,
    slogan: typeof rawShop.slogan === 'string' ? rawShop.slogan : defaults.shop.slogan,
    address: typeof rawShop.address === 'string' ? rawShop.address : defaults.shop.address,
    phone: typeof rawShop.phone === 'string' ? rawShop.phone : defaults.shop.phone,
    hours: typeof rawShop.hours === 'string' ? rawShop.hours : defaults.shop.hours,
    barbersCount: Math.min(20, Math.max(1, Math.floor(Number(rawShop.barbersCount) || defaults.shop.barbersCount))),
    isOpen: typeof rawShop.isOpen === 'boolean' ? rawShop.isOpen : defaults.shop.isOpen,
    accentColor: ACCENT_PALETTE[rawShop.accentColor] ? rawShop.accentColor : defaults.shop.accentColor,
    avatarDataUrl:
      typeof rawShop.avatarDataUrl === 'string' &&
      (rawShop.avatarDataUrl.startsWith('data:image/') || /^https?:\/\//i.test(rawShop.avatarDataUrl))
        ? rawShop.avatarDataUrl
        : null,
    showProducts: typeof rawShop.showProducts === 'boolean' ? rawShop.showProducts : defaults.shop.showProducts,
  };

  const services = Array.isArray(raw.services) ? raw.services : defaults.services;
  const products = Array.isArray(raw.products) ? raw.products : defaults.products;
  const queue = Array.isArray(raw.queue) ? raw.queue : defaults.queue;
  const rawStats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
  const stats = {
    completedToday: Math.max(0, Math.floor(Number(rawStats.completedToday) ?? defaults.stats.completedToday)),
    revenueToday: Math.max(0, Number(rawStats.revenueToday) ?? defaults.stats.revenueToday),
  };

  return { shop, services, products, queue, stats };
}

export function loadState(backend, queryOptions = {}) {
  if (isSupabaseBackend(backend)) {
    return fetchBarbershopState(backend, queryOptions);
  }

  const kv = resolveKeyValueBackend(backend);
  try {
    if (kv && typeof kv.getItem === 'function') {
      const serialized = kv.getItem(STORAGE_KEY);
      if (serialized) {
        const normalized = normalizeLegacyState(JSON.parse(serialized));
        memoryStateFallback = normalized;
        return normalized;
      }
    }
  } catch {
    // Fallback cleanly on storage or JSON error
  }

  if (memoryStateFallback) {
    return normalizeLegacyState(memoryStateFallback);
  }

  const initial = createDefaultState();
  memoryStateFallback = initial;
  saveState(initial, kv);
  return initial;
}

export function saveState(state, backend) {
  if (isSupabaseBackend(backend)) {
    if (!state?.shop?.id) {
      return Promise.resolve(false);
    }
    return updateBarbershopInDb(backend, state.shop.id, state.shop)
      .then(() => true)
      .catch(() => false);
  }

  const normalized = normalizeLegacyState(state);
  memoryStateFallback = normalized;
  const kv = resolveKeyValueBackend(backend);

  try {
    if (kv && typeof kv.setItem === 'function') {
      kv.setItem(STORAGE_KEY, JSON.stringify(normalized));
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function loadClientTickets(storageBackend) {
  const backend = resolveKeyValueBackend(storageBackend);
  try {
    if (backend && typeof backend.getItem === 'function') {
      const raw = backend.getItem(CLIENT_TICKETS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const clean = parsed.map((id) => String(id));
          memoryTicketsFallback = clean;
          return clean;
        }
      }
    }
  } catch {
    // Ignore storage read failure
  }
  return [...memoryTicketsFallback];
}

export function saveClientTickets(ticketIds, storageBackend) {
  const clean = Array.isArray(ticketIds) ? ticketIds.map((id) => String(id)) : [];
  memoryTicketsFallback = clean;
  const backend = resolveKeyValueBackend(storageBackend);
  try {
    if (backend && typeof backend.setItem === 'function') {
      backend.setItem(CLIENT_TICKETS_KEY, JSON.stringify(clean));
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
