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
 * Supabase Postgres + RPC + Storage repository layer (RF10 / RF12 / RNF07 / Pentest V-01..V-10, B-01..B-03).
 */

const SAFE_STORAGE_LOGO_RE =
  /^https:\/\/[a-z0-9-]+\.supabase\.co\/storage\/v1\/object\/public\/shop-logos\/([0-9a-f-]{36}\/[a-zA-Z0-9._-]+\.(?:jpg|jpeg|png|webp))$/i;

const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;

const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]+/g;
const CONTROL_AND_ANGLE_RE = /[\u0000-\u001F\u007F-\u009F<>]+/g;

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

export function isSafeLogoUrl(url, { allowDataUrl = false } = {}) {
  if (url === null || url === undefined || url === '') return false;
  const str = String(url).trim();
  if (SAFE_STORAGE_LOGO_RE.test(str)) return true;
  if (allowDataUrl && SAFE_RASTER_DATA_URL_RE.test(str)) return true;
  return false;
}

export function extractStoragePathFromPublicUrl(url, bucket = 'shop-logos') {
  if (typeof url !== 'string' || !url.trim()) return null;
  const marker = `/storage/v1/object/public/${encodeURIComponent(bucket)}/`;
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  const rawPath = url.slice(idx + marker.length).split('?')[0];
  if (!rawPath) return null;
  return rawPath
    .split('/')
    .filter(Boolean)
    .map((seg) => decodeURIComponent(seg))
    .join('/');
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
      stripeSubscriptionId: null,
      subscriptionStatus: 'inactive',
      subscriptionPlan: null,
      currentPeriodEnd: null,
      isAvailable: false,
    };
  }

  const theme = ACCENT_PALETTE[row.theme_id] ? row.theme_id : defaults.accentColor;
  const rawLogo = typeof row.logo_url === 'string' ? row.logo_url.trim() : '';
  const logoUrl = isSafeLogoUrl(rawLogo, { allowDataUrl: false }) ? rawLogo : null;
  const hasBillingColumn = row.subscription_status !== undefined;

  return {
    id: String(row.id || ''),
    ownerId: row.owner_id ? String(row.owner_id) : null,
    slug:
      typeof row.slug === 'string' && row.slug.trim()
        ? row.slug.trim()
        : slugify(row.name || defaults.name),
    name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : defaults.name,
    slogan: typeof row.slogan === 'string' ? row.slogan : '',
    address: typeof row.address === 'string' ? row.address : '',
    phone: typeof row.phone === 'string' ? row.phone : '',
    hours: typeof row.hours === 'string' ? row.hours : defaults.hours,
    barbersCount: Math.min(
      20,
      Math.max(1, Math.floor(Number(row.barbers_count) || defaults.barbersCount))
    ),
    isOpen: typeof row.is_open === 'boolean' ? row.is_open : true,
    accentColor: theme,
    avatarDataUrl: logoUrl,
    logoUrl,
    showProducts: typeof row.show_products_tab === 'boolean' ? row.show_products_tab : true,
    stripeCustomerId: row.stripe_customer_id || null,
    stripeSubscriptionId: row.stripe_subscription_id || null,
    subscriptionStatus: hasBillingColumn ? row.subscription_status || 'inactive' : null,
    subscriptionPlan: row.subscription_plan || null,
    currentPeriodEnd: row.current_period_end || null,
    isAvailable: typeof row.is_available === 'boolean' ? row.is_available : undefined,
  };
}

export function buildSafeShopUpdatePayload(shop) {
  // SECURITY (RNF07 / RNF09 / V-05 / V-09 / V-10): Never include billing or owner columns.
  const payload = {
    name: String(shop.name || '').trim().slice(0, 80) || 'Barbearia',
    slogan: String(shop.slogan ?? '').trim().slice(0, 140),
    address: String(shop.address ?? '').trim().slice(0, 160),
    phone: String(shop.phone ?? '').trim().slice(0, 40),
    hours: String(shop.hours ?? '').trim().slice(0, 80),
    barbers_count: Math.min(20, Math.max(1, Math.floor(Number(shop.barbersCount) || 1))),
    is_open: Boolean(shop.isOpen),
    theme_id: ACCENT_PALETTE[shop.accentColor] ? shop.accentColor : 'amber',
    show_products_tab: Boolean(shop.showProducts),
  };

  if (shop.slug) {
    payload.slug = slugify(shop.slug);
  }
  if (shop.logoUrl !== undefined || shop.avatarDataUrl !== undefined) {
    const candidateLogo = shop.logoUrl ?? shop.avatarDataUrl ?? null;
    if (candidateLogo !== null && candidateLogo !== '') {
      if (!isSafeLogoUrl(candidateLogo, { allowDataUrl: false })) {
        throw new Error('URL de logo inválida: permitido apenas bucket público shop-logos.');
      }
      payload.logo_url = String(candidateLogo).trim();
    } else {
      payload.logo_url = null;
    }
  }

  return payload;
}

export function mapRowsToAppState(
  { shopRow, serviceRows = [], productRows = [], queueRows = [], statsError = false },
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

    // B-01: Prefer immutable snapshots captured at queue entry time
    const hasPriceSnapshot =
      q.service_price_snapshot !== null &&
      q.service_price_snapshot !== undefined &&
      Number.isFinite(Number(q.service_price_snapshot));
    const hasDurationSnapshot =
      q.service_duration_snapshot !== null &&
      q.service_duration_snapshot !== undefined &&
      Number.isFinite(Number(q.service_duration_snapshot));
    const hasNameSnapshot =
      typeof q.service_name_snapshot === 'string' && q.service_name_snapshot.trim() !== '';

    const price = hasPriceSnapshot ? Math.max(0, Number(q.service_price_snapshot)) : srv ? srv.price : 0;
    const durationMin = hasDurationSnapshot
      ? Math.max(1, Math.round(Number(q.service_duration_snapshot)))
      : srv
      ? srv.durationMin
      : 30;
    const serviceName = hasNameSnapshot
      ? q.service_name_snapshot.trim()
      : srv
      ? srv.name
      : 'Corte';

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
      statsError: Boolean(statsError),
    },
  };
}

async function fetchOwnerShopDetails(supabase, shopRow, includeTodayStats) {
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

  const statsError = Boolean(includeTodayStats && completedQueueRes.error);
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
    statsError,
  });
}

async function fetchPublicShopBundle(supabase, slug) {
  if (typeof supabase.rpc !== 'function') {
    throw new Error('Cliente Supabase sem suporte a RPC para consulta pública segura.');
  }
  const cleanSlug = slugify(slug);
  if (!cleanSlug) return null;

  const { data: bundle, error } = await supabase.rpc('get_public_shop_bundle', {
    p_slug: cleanSlug,
  });
  if (error) throw error;
  if (!bundle || !bundle.shop) {
    return null;
  }

  return mapRowsToAppState({
    shopRow: bundle.shop,
    serviceRows: bundle.services || [],
    productRows: bundle.products || [],
    queueRows: bundle.queue || [],
    statsError: false,
  });
}

export async function fetchBarbershopState(
  supabase,
  { slug = null, ownerId = null, barbershopId = null, includeTodayStats = false } = {}
) {
  // V-04: Never fallback to `.order('created_at').limit(1)` when no tenant identifier is given
  if (!barbershopId && !ownerId && !slug) {
    return null;
  }

  if (barbershopId || ownerId) {
    let shopQuery = supabase.from('barbershops').select('*');
    if (barbershopId) {
      shopQuery = shopQuery.eq('id', barbershopId).maybeSingle();
    } else {
      shopQuery = shopQuery.eq('owner_id', ownerId).maybeSingle();
    }

    const { data: shopRow, error: shopError } = await shopQuery;
    if (shopError) throw shopError;
    if (!shopRow) return null;

    return fetchOwnerShopDetails(supabase, shopRow, includeTodayStats);
  }

  // Public / slug resolution path (V-03):
  // If user has an active session, check if they own this exact slug under owner-only RLS;
  // otherwise read strictly via `get_public_shop_bundle` RPC (zero billing/PII exposure).
  const sessionRes = await supabase.auth?.getSession?.();
  const activeUid = sessionRes?.data?.session?.user?.id || null;
  if (activeUid) {
    const { data: ownedShop, error: ownedErr } = await supabase
      .from('barbershops')
      .select('*')
      .eq('slug', slugify(slug))
      .maybeSingle();
    if (!ownedErr && ownedShop && String(ownedShop.owner_id) === String(activeUid)) {
      return fetchOwnerShopDetails(supabase, ownedShop, true);
    }
  }

  return fetchPublicShopBundle(supabase, slug);
}

export async function createBarbershopForOwner(supabase, { ownerId, shopName }) {
  const cleanName = String(shopName || '').trim().slice(0, 80) || 'Minha Barbearia';
  const baseSlug = slugify(cleanName) || 'barbearia';

  // B-03: Retry up to 4 attempts on slug unique constraint conflict (23505)
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const candidateSlug =
      attempt === 0
        ? baseSlug
        : `${baseSlug}-${Math.random().toString(36).slice(2, 6)}`;

    const { data, error } = await supabase
      .from('barbershops')
      .insert({
        owner_id: ownerId,
        slug: candidateSlug,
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

    if (!error && data) {
      return data;
    }

    lastError = error;
    const isSlugConflict =
      error?.code === '23505' ||
      /slug.*uso|duplicate key|barbershops_slug_key/i.test(String(error?.message || ''));
    if (!isSlugConflict) {
      throw error;
    }
  }

  throw lastError || new Error('Não foi possível gerar um endereço único para a barbearia.');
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
      name: String(service.name || '').trim().slice(0, 80),
      category: SERVICE_CATEGORIES.includes(service.category) ? service.category : 'Cabelo',
      price: Math.max(0, Number(service.price) || 0),
      duration_min: Math.max(5, Math.min(240, Math.round(Number(service.durationMin) || 30))),
      description: String(service.description || '').trim().slice(0, 240),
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
      name: String(service.name || '').trim().slice(0, 80),
      category: SERVICE_CATEGORIES.includes(service.category) ? service.category : 'Cabelo',
      price: Math.max(0, Number(service.price) || 0),
      duration_min: Math.max(5, Math.min(240, Math.round(Number(service.durationMin) || 30))),
      description: String(service.description || '').trim().slice(0, 240),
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
      name: String(product.name || '').trim().slice(0, 80),
      category: PRODUCT_CATEGORIES.includes(product.category) ? product.category : 'Finalizadores',
      price: Math.max(0, Number(product.price) || 0),
      stock: PRODUCT_AVAILABILITY[product.availability] ? product.availability : 'in_stock',
      description: String(product.description || '').trim().slice(0, 240),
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
      name: String(product.name || '').trim().slice(0, 80),
      category: PRODUCT_CATEGORIES.includes(product.category) ? product.category : 'Finalizadores',
      price: Math.max(0, Number(product.price) || 0),
      stock: PRODUCT_AVAILABILITY[product.availability] ? product.availability : 'in_stock',
      description: String(product.description || '').trim().slice(0, 240),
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
    .replace(INVISIBLE_UNICODE_RE, '')
    .replace(CONTROL_AND_ANGLE_RE, ' ')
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

export async function joinQueueInDb(
  supabase,
  { slug = null, barbershopId = null, customerName, serviceId, notes }
) {
  const { clientName, note } = validateAndSanitizeQueueEntry({ customerName, notes });

  if (typeof supabase.rpc === 'function') {
    const { data, error } = await supabase.rpc('join_public_queue', {
      p_slug: slug ? slugify(slug) : null,
      p_client_name: clientName,
      p_service_id: serviceId,
      p_note: note,
      p_barbershop_id: barbershopId || null,
    });
    if (error) throw error;
    return data;
  }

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
  // V-10 / B-01: Server trigger guard_queue_entry_update stamps started_at = now()
  const { data, error } = await supabase
    .from('queue_entries')
    .update({ status: 'in_service' })
    .eq('id', entryId)
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function completeCustomerInDb(supabase, entryId) {
  // V-10 / B-01: Server trigger guard_queue_entry_update stamps completed_at = now()
  const { data, error } = await supabase
    .from('queue_entries')
    .update({ status: 'completed' })
    .eq('id', entryId)
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function removeCustomerInDb(supabase, entryId) {
  const { data, error } = await supabase
    .from('queue_entries')
    .update({ status: 'removed' })
    .eq('id', entryId)
    .select('*')
    .single();

  if (error) throw error;
  return data;
}

export async function uploadShopLogoToStorage(
  supabase,
  barbershopId,
  blob,
  { previousLogoUrl = undefined } = {}
) {
  const bucket = getSupabaseConfig().storageBucket || 'shop-logos';
  let oldLogoUrl = previousLogoUrl;
  if (oldLogoUrl === undefined) {
    const { data: currentShop } = await supabase
      .from('barbershops')
      .select('logo_url')
      .eq('id', barbershopId)
      .maybeSingle();
    oldLogoUrl = currentShop?.logo_url || null;
  }

  const objectPath = `${barbershopId}/logo-${Date.now()}.jpg`;

  const { error: uploadError } = await supabase.storage.from(bucket).upload(objectPath, blob, {
    contentType: 'image/jpeg',
    upsert: true,
  });

  if (uploadError) throw uploadError;

  const { data } = supabase.storage.from(bucket).getPublicUrl(objectPath);
  const publicUrl = data?.publicUrl;
  if (!publicUrl || !isSafeLogoUrl(publicUrl, { allowDataUrl: false })) {
    throw new Error('Não foi possível obter uma URL pública segura do ícone enviado.');
  }

  const { error: updateError } = await supabase
    .from('barbershops')
    .update({ logo_url: publicUrl })
    .eq('id', barbershopId)
    .select('id')
    .single();

  if (updateError) throw updateError;

  // V-09: Clean up previous logo object in Storage to prevent orphan accumulation
  const oldPath = extractStoragePathFromPublicUrl(oldLogoUrl, bucket);
  if (oldPath && oldPath !== objectPath && oldPath.startsWith(`${barbershopId}/`)) {
    await supabase.storage
      .from(bucket)
      .remove([oldPath])
      .catch(() => {});
  }

  return publicUrl;
}

export async function clearShopLogoInDb(
  supabase,
  barbershopId,
  { previousLogoUrl = undefined } = {}
) {
  const bucket = getSupabaseConfig().storageBucket || 'shop-logos';
  let oldLogoUrl = previousLogoUrl;
  if (oldLogoUrl === undefined) {
    const { data: currentShop } = await supabase
      .from('barbershops')
      .select('logo_url')
      .eq('id', barbershopId)
      .maybeSingle();
    oldLogoUrl = currentShop?.logo_url || null;
  }

  const { error } = await supabase
    .from('barbershops')
    .update({ logo_url: null })
    .eq('id', barbershopId)
    .select('id')
    .single();

  if (error) throw error;

  const oldPath = extractStoragePathFromPublicUrl(oldLogoUrl, bucket);
  if (oldPath && oldPath.startsWith(`${barbershopId}/`)) {
    await supabase.storage
      .from(bucket)
      .remove([oldPath])
      .catch(() => {});
  }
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
    name:
      typeof rawShop.name === 'string' && rawShop.name.trim()
        ? rawShop.name.trim()
        : defaults.shop.name,
    slogan: typeof rawShop.slogan === 'string' ? rawShop.slogan : defaults.shop.slogan,
    address: typeof rawShop.address === 'string' ? rawShop.address : defaults.shop.address,
    phone: typeof rawShop.phone === 'string' ? rawShop.phone : defaults.shop.phone,
    hours: typeof rawShop.hours === 'string' ? rawShop.hours : defaults.shop.hours,
    barbersCount: Math.min(
      20,
      Math.max(1, Math.floor(Number(rawShop.barbersCount) || defaults.shop.barbersCount))
    ),
    isOpen: typeof rawShop.isOpen === 'boolean' ? rawShop.isOpen : defaults.shop.isOpen,
    accentColor: ACCENT_PALETTE[rawShop.accentColor]
      ? rawShop.accentColor
      : defaults.shop.accentColor,
    avatarDataUrl: isSafeLogoUrl(rawShop.avatarDataUrl, { allowDataUrl: true })
      ? rawShop.avatarDataUrl
      : null,
    showProducts:
      typeof rawShop.showProducts === 'boolean' ? rawShop.showProducts : defaults.shop.showProducts,
  };

  const services = Array.isArray(raw.services) ? raw.services : defaults.services;
  const products = Array.isArray(raw.products) ? raw.products : defaults.products;
  const queue = Array.isArray(raw.queue) ? raw.queue : defaults.queue;
  const rawStats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
  const stats = {
    completedToday: Math.max(
      0,
      Math.floor(Number(rawStats.completedToday) ?? defaults.stats.completedToday)
    ),
    revenueToday: Math.max(0, Number(rawStats.revenueToday) ?? defaults.stats.revenueToday),
    statsError: false,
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
      return Promise.reject(new Error('Barbearia inválida para atualização.'));
    }
    // B-02: Propagate real DB/RLS errors instead of swallowing with .catch(() => false)
    return updateBarbershopInDb(backend, state.shop.id, state.shop).then(() => true);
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
