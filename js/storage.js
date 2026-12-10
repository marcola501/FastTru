import {
  ACCENT_PALETTE,
  CLIENT_TICKETS_KEY,
  PRODUCT_AVAILABILITY,
  PRODUCT_CATEGORIES,
  SERVICE_CATEGORIES,
  STORAGE_KEY,
  createDefaultState,
} from './constants.js';

/**
 * Isolated persistence layer (RNF01 / RNF05).
 * Structured cleanly around shop, services, products, queue, and stats
 * so localStorage can be swapped for Cloud Firestore + Firebase Auth
 * without altering domain or UI logic.
 */

let memoryStateFallback = null;
let memoryTicketsFallback = [];

function resolveBackend(storageBackend) {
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

function normalizeState(raw) {
  const defaults = createDefaultState();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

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
    avatarDataUrl: typeof rawShop.avatarDataUrl === 'string' && rawShop.avatarDataUrl.startsWith('data:image/')
      ? rawShop.avatarDataUrl
      : null,
    showProducts: typeof rawShop.showProducts === 'boolean' ? rawShop.showProducts : defaults.shop.showProducts,
  };

  const services = Array.isArray(raw.services)
    ? raw.services
        .filter((s) => s && typeof s === 'object' && typeof s.name === 'string')
        .map((s) => ({
          id: String(s.id || `srv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
          name: s.name.trim() || 'Serviço',
          category: SERVICE_CATEGORIES.includes(s.category) ? s.category : 'Cabelo',
          description: typeof s.description === 'string' ? s.description : '',
          price: Math.max(0, Number(s.price) || 0),
          durationMin: Math.max(1, Math.round(Number(s.durationMin) || 30)),
        }))
    : defaults.services;

  const products = Array.isArray(raw.products)
    ? raw.products
        .filter((p) => p && typeof p === 'object' && typeof p.name === 'string')
        .map((p) => ({
          id: String(p.id || `prd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
          name: p.name.trim() || 'Produto',
          category: PRODUCT_CATEGORIES.includes(p.category) ? p.category : 'Finalizadores',
          description: typeof p.description === 'string' ? p.description : '',
          price: Math.max(0, Number(p.price) || 0),
          availability: PRODUCT_AVAILABILITY[p.availability] ? p.availability : 'in_stock',
        }))
    : defaults.products;

  const queue = Array.isArray(raw.queue)
    ? raw.queue
        .filter((q) => q && typeof q === 'object' && typeof q.customerName === 'string')
        .map((q) => ({
          id: String(q.id || `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
          customerName: q.customerName.trim() || 'Cliente',
          serviceId: String(q.serviceId || ''),
          serviceName: typeof q.serviceName === 'string' ? q.serviceName : 'Corte',
          price: Math.max(0, Number(q.price) || 0),
          durationMin: Math.max(1, Math.round(Number(q.durationMin) || 30)),
          notes: typeof q.notes === 'string' ? q.notes : '',
          status: q.status === 'in_service' ? 'in_service' : 'waiting',
          joinedAt: Number(q.joinedAt) || Date.now(),
          startedAt: q.status === 'in_service' ? (Number(q.startedAt) || Date.now()) : null,
        }))
    : defaults.queue;

  const rawStats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
  const stats = {
    completedToday: Math.max(0, Math.floor(Number(rawStats.completedToday) ?? defaults.stats.completedToday)),
    revenueToday: Math.max(0, Number(rawStats.revenueToday) ?? defaults.stats.revenueToday),
  };

  return { shop, services, products, queue, stats };
}

export function loadState(storageBackend) {
  const backend = resolveBackend(storageBackend);
  try {
    if (backend && typeof backend.getItem === 'function') {
      const serialized = backend.getItem(STORAGE_KEY);
      if (serialized) {
        const parsed = JSON.parse(serialized);
        const normalized = normalizeState(parsed);
        memoryStateFallback = normalized;
        return normalized;
      }
    }
  } catch {
    // Fallback cleanly to memory or default state on storage/JSON errors
  }

  if (memoryStateFallback) {
    return normalizeState(memoryStateFallback);
  }

  const initial = createDefaultState();
  memoryStateFallback = initial;
  saveState(initial, backend);
  return initial;
}

export function saveState(state, storageBackend) {
  const normalized = normalizeState(state);
  memoryStateFallback = normalized;
  const backend = resolveBackend(storageBackend);

  try {
    if (backend && typeof backend.setItem === 'function') {
      backend.setItem(STORAGE_KEY, JSON.stringify(normalized));
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

export function loadClientTickets(storageBackend) {
  const backend = resolveBackend(storageBackend);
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
  const backend = resolveBackend(storageBackend);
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
