import {
  isSubscriptionActive,
  openStripeCustomerPortal,
  startStripeCheckout,
} from './billing.js';
import { getSupabaseConfig, isSupabaseConfigured, resolveSiteUrl } from './config.js';
import { ACCENT_PALETTE, createDefaultState } from './constants.js';
import { processAvatarBlob } from './imageUtils.js';
import { computeQueueSchedule, slugify } from './queueAlgorithm.js';
import { ACTIONS, ROLES, assertPermission } from './rbac.js';
import { subscribeToBarbershopRealtime } from './realtime.js';
import {
  callCustomerInDb,
  clearShopLogoInDb,
  completeCustomerInDb,
  createBarbershopForOwner,
  createProductInDb,
  createServiceInDb,
  deleteProductInDb,
  deleteServiceInDb,
  joinQueueInDb,
  loadClientTickets,
  loadState,
  removeCustomerInDb,
  saveClientTickets,
  saveState,
  updateProductInDb,
  updateServiceInDb,
  uploadShopLogoToStorage,
} from './storage.js';
import { getSupabaseClient, resetSupabaseClientCache } from './supabaseClient.js';
import {
  applyBrandTheme,
  closeModal,
  openAuthModal,
  openConfirmModal,
  openProductModal,
  openServiceModal,
  openShareModal,
  renderAppStateScreen,
  renderCustomizeTab,
  renderEnvBanner,
  renderOwnerQueueBar,
  renderProductsTab,
  renderQueueFormState,
  renderQueueLists,
  renderQueuePreview,
  renderRealtimeStatus,
  renderServicesTab,
  renderShopHeader,
  renderSubscriptionGateBanner,
  renderTabs,
  renderTopAuthControls,
  showToast,
} from './ui.js';

const SANDBOX_FLAG_KEY = 'barberqueue_sandbox_mode_v2';
const PENDING_SHOP_NAME_KEY = 'barberqueue_pending_shop_name_v2';

let supabase = null;
let sessionUser = null;
let state = createDefaultState();
let hasLoadedShop = false;
let clientTickets = loadClientTickets();

let role = ROLES.CLIENT;
let ownerPreviewingAsClient = false;
let activeTab = 'queue';
let selectedServiceCategory = 'Todos';
let selectedQueueServiceId = '';
let pendingConfirmHandler = null;
let billingBusy = false;

let cleanupRealtime = null;
let currentRealtimeShopId = null;
let realtimeRefreshTimer = null;
let lastRealtimeStatus = 'CLOSED';
let isBrowserOnline = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
let needsRealtimeResync = false;

function extractRequestedSlug() {
  const pathMatch = window.location.pathname.match(/^\/b\/([a-z0-9-]+)\/?$/i);
  if (pathMatch && pathMatch[1]) {
    return slugify(pathMatch[1]);
  }

  const params = new URLSearchParams(window.location.search);
  const rawSlug = params.get('slug') || params.get('barbearia');
  return rawSlug ? slugify(rawSlug) : null;
}

function isSandboxRequested() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('sandbox') === '1') {
    try {
      sessionStorage.setItem(SANDBOX_FLAG_KEY, '1');
    } catch {
      // Ignore sessionStorage block
    }
    return true;
  }
  try {
    return sessionStorage.getItem(SANDBOX_FLAG_KEY) === '1';
  } catch {
    return false;
  }
}

function isAuthenticatedShopOwner() {
  return Boolean(
    hasLoadedShop &&
      sessionUser?.id &&
      state?.shop?.ownerId &&
      String(sessionUser.id) === String(state.shop.ownerId)
  );
}

function computeEffectiveRole() {
  if (!isAuthenticatedShopOwner()) {
    return ROLES.CLIENT;
  }
  return ownerPreviewingAsClient ? ROLES.CLIENT : ROLES.OWNER;
}

function buildPublicShareUrl() {
  const cleanSlug = slugify(state.shop.slug || state.shop.name);
  const { siteUrl } = getSupabaseConfig();
  const isLocalStaticServer =
    !siteUrl &&
    typeof window !== 'undefined' &&
    /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname) &&
    !window.location.pathname.startsWith('/b/');

  const url = isLocalStaticServer
    ? new URL(resolveSiteUrl('/'))
    : new URL(resolveSiteUrl(`/b/${encodeURIComponent(cleanSlug)}`));

  if (isLocalStaticServer) {
    url.searchParams.set('slug', cleanSlug);
  }
  if (supabase?.isSandbox) {
    url.searchParams.set('sandbox', '1');
  }
  return url.toString();
}

function syncDocumentMetadata() {
  if (hasLoadedShop && state?.shop?.name) {
    document.title = `${state.shop.name} — BarberQueue`;
    applyBrandTheme(state.shop.accentColor);
  }
}

function ensureValidActiveTab() {
  if (role === ROLES.CLIENT) {
    if (activeTab === 'customize') {
      activeTab = 'queue';
    }
    if (activeTab === 'products' && !state.shop.showProducts) {
      activeTab = 'queue';
    }
  }
}

function renderAll() {
  role = computeEffectiveRole();
  ensureValidActiveTab();
  syncDocumentMetadata();

  renderEnvBanner({ isSandbox: Boolean(supabase?.isSandbox) });
  renderTopAuthControls({
    role,
    isAuthenticatedOwner: isAuthenticatedShopOwner(),
    sessionUser,
    hasShop: hasLoadedShop,
  });

  if (!hasLoadedShop) {
    return;
  }

  const now = Date.now();
  const subActive = isSubscriptionActive(state.shop, now);

  // RF15: Public Client Page shows a neutral unavailable screen without exposing owner billing details
  if (role === ROLES.CLIENT && !subActive) {
    renderSubscriptionGateBanner({ shop: state.shop, role, billingBusy });
    renderAppStateScreen({ mode: 'unavailable', shopName: state.shop.name });
    return;
  }

  renderAppStateScreen({ mode: null });

  const schedule = computeQueueSchedule(state.queue, state.shop.barbersCount, now);

  if (!selectedQueueServiceId || !state.services.some((s) => s.id === selectedQueueServiceId)) {
    selectedQueueServiceId = state.services[0]?.id || '';
  }

  renderSubscriptionGateBanner({ shop: state.shop, role, billingBusy });
  renderShopHeader({ shop: state.shop, schedule, role });
  renderTabs({
    role,
    activeTab,
    showProducts: state.shop.showProducts,
    waitingCount: schedule.waitingCount,
  });
  renderOwnerQueueBar({ shop: state.shop, stats: state.stats, role });
  renderQueueFormState({
    shop: state.shop,
    services: state.services,
    selectedServiceId: selectedQueueServiceId,
    schedule,
    role,
  });
  renderQueueLists({
    schedule,
    role,
    clientTickets,
    subscriptionActive: subActive,
  });
  renderServicesTab({
    services: state.services,
    selectedCategory: selectedServiceCategory,
    role,
    isOpen: state.shop.isOpen,
    subscriptionActive: subActive,
  });
  renderCustomizeTab({ shop: state.shop, role, billingBusy });
  renderProductsTab({ products: state.products, shop: state.shop, role });
}

function refreshLiveEstimates() {
  if (!hasLoadedShop) return;
  const now = Date.now();
  const subActive = isSubscriptionActive(state.shop, now);
  if (role === ROLES.CLIENT && !subActive) {
    return;
  }
  const schedule = computeQueueSchedule(state.queue, state.shop.barbersCount, now);

  renderShopHeader({ shop: state.shop, schedule, role });
  renderQueueLists({
    schedule,
    role,
    clientTickets,
    subscriptionActive: subActive,
  });

  const serviceSelect = document.getElementById('queue-service-select');
  const serviceId = serviceSelect?.value || selectedQueueServiceId;
  const service = state.services.find((s) => s.id === serviceId) || state.services[0] || null;
  renderQueuePreview({ schedule, service });
}

function attachRealtimeForCurrentShop() {
  if (!supabase || !hasLoadedShop || !state?.shop?.id) {
    cleanupRealtime?.();
    cleanupRealtime = null;
    currentRealtimeShopId = null;
    lastRealtimeStatus = 'CLOSED';
    renderRealtimeStatus('CLOSED', { isOnline: isBrowserOnline });
    return;
  }

  if (currentRealtimeShopId === state.shop.id && cleanupRealtime) {
    return;
  }

  cleanupRealtime?.();
  currentRealtimeShopId = state.shop.id;

  const scheduleRealtimeReload = () => {
    if (realtimeRefreshTimer) clearTimeout(realtimeRefreshTimer);
    realtimeRefreshTimer = setTimeout(() => {
      reloadCurrentShop({ barbershopId: currentRealtimeShopId, silent: true });
    }, 120);
  };

  cleanupRealtime = subscribeToBarbershopRealtime(supabase, currentRealtimeShopId, {
    onBarbershopChange: scheduleRealtimeReload,
    onQueueChange: scheduleRealtimeReload,
    onStatusChange: (status) => {
      lastRealtimeStatus = status;
      renderRealtimeStatus(status, { isOnline: isBrowserOnline });

      if (
        status === 'RECONNECTING' ||
        status === 'CHANNEL_ERROR' ||
        status === 'TIMED_OUT'
      ) {
        needsRealtimeResync = true;
      } else if (status === 'SUBSCRIBED' && needsRealtimeResync) {
        needsRealtimeResync = false;
        scheduleRealtimeReload();
      }
    },
  });
}

async function reloadCurrentShop({
  slug = undefined,
  ownerId = undefined,
  barbershopId = undefined,
  silent = false,
} = {}) {
  if (!supabase) return;

  const requestedSlug = slug !== undefined ? slug : extractRequestedSlug();
  const targetOwnerId =
    ownerId !== undefined
      ? ownerId
      : !requestedSlug && sessionUser?.id
      ? sessionUser.id
      : null;

  try {
    if (!silent && !hasLoadedShop) {
      renderAppStateScreen({ mode: 'loading' });
    }

    const loaded = await loadState(supabase, {
      barbershopId: barbershopId || null,
      slug: barbershopId ? null : requestedSlug,
      ownerId: barbershopId || requestedSlug ? null : targetOwnerId,
      includeTodayStats: Boolean(sessionUser?.id),
    });

    if (!loaded) {
      hasLoadedShop = false;
      attachRealtimeForCurrentShop();
      renderTopAuthControls({
        role: ROLES.CLIENT,
        isAuthenticatedOwner: false,
        sessionUser,
        hasShop: false,
      });
      renderAppStateScreen({ mode: 'not_found', slug: requestedSlug || '' });
      return;
    }

    state = loaded;
    hasLoadedShop = true;
    renderAll();
    attachRealtimeForCurrentShop();
  } catch (err) {
    needsRealtimeResync = true;
    if (!hasLoadedShop) {
      renderAppStateScreen({ mode: 'network_error' });
    }
    if (!silent) {
      showToast(err?.message || 'Erro ao sincronizar dados da barbearia.', 'error');
    }
  }
}

async function runAction(action, asyncFn) {
  try {
    role = computeEffectiveRole();
    assertPermission(role, action, {
      isOpen: state.shop.isOpen,
      subscriptionActive: isSubscriptionActive(state.shop),
    });
    await asyncFn();
  } catch (err) {
    showToast(err?.message || 'Não foi possível executar esta ação.', 'error');
  }
}

function setOwnerViewMode(targetRole) {
  if (!isAuthenticatedShopOwner()) {
    openAuthModal({ mode: 'login', isSandbox: Boolean(supabase?.isSandbox) });
    return;
  }

  ownerPreviewingAsClient = targetRole === ROLES.CLIENT;
  closeModal();
  renderAll();
  showToast(
    ownerPreviewingAsClient
      ? 'Visualizando como Cliente (somente leitura).'
      : 'Modo Painel do Dono ativado.',
    'info'
  );
}

async function handleAuthFormSubmit(form) {
  if (!supabase) return;
  const data = new FormData(form);
  const authMode = String(data.get('authMode') || 'login');
  const email = String(data.get('email') || '').trim();
  const password = String(data.get('password') || '');
  const shopName = String(data.get('shopName') || '').trim();

  const submitBtn = document.getElementById('btn-submit-auth');
  if (submitBtn) submitBtn.disabled = true;

  try {
    if (authMode === 'signup') {
      if (!shopName) {
        showToast('Informe o nome da sua barbearia.', 'warning');
        return;
      }

      const { data: signUpData, error } = await supabase.auth.signUp({ email, password });
      if (error) throw error;

      if (!signUpData?.session) {
        try {
          sessionStorage.setItem(PENDING_SHOP_NAME_KEY, shopName);
        } catch {
          // Ignore sessionStorage failure
        }
        closeModal();
        showToast(
          'Conta criada! Confirme seu e-mail e faça login para concluir a criação da barbearia.',
          'info'
        );
        return;
      }

      sessionUser = signUpData.user;
      const createdShop = await createBarbershopForOwner(supabase, {
        ownerId: sessionUser.id,
        shopName,
      });

      ownerPreviewingAsClient = false;
      activeTab = 'customize';
      closeModal();

      // Clear /b/:slug or ?slug= from URL if navigating to newly created owner shop
      const cleanUrl = new URL(window.location.href);
      if (cleanUrl.pathname.startsWith('/b/')) {
        cleanUrl.pathname = '/';
      }
      cleanUrl.searchParams.delete('slug');
      cleanUrl.searchParams.delete('barbearia');
      window.history.replaceState({}, '', cleanUrl.toString());

      await reloadCurrentShop({ barbershopId: createdShop.id });
      showToast('Barbearia criada! Ative sua assinatura para liberar a fila pública.', 'success');
      return;
    }

    const { data: signInData, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;

    sessionUser = signInData.user;
    let ownerShopState = await loadState(supabase, {
      ownerId: sessionUser.id,
      includeTodayStats: true,
    });

    if (!ownerShopState) {
      let pendingName = 'Minha Barbearia';
      try {
        pendingName = sessionStorage.getItem(PENDING_SHOP_NAME_KEY) || pendingName;
        sessionStorage.removeItem(PENDING_SHOP_NAME_KEY);
      } catch {
        // Ignore storage error
      }
      await createBarbershopForOwner(supabase, {
        ownerId: sessionUser.id,
        shopName: pendingName,
      });
      ownerShopState = await loadState(supabase, {
        ownerId: sessionUser.id,
        includeTodayStats: true,
      });
    }

    ownerPreviewingAsClient = false;
    closeModal();

    const cleanUrl = new URL(window.location.href);
    if (cleanUrl.pathname.startsWith('/b/')) {
      cleanUrl.pathname = '/';
    }
    cleanUrl.searchParams.delete('slug');
    cleanUrl.searchParams.delete('barbearia');
    window.history.replaceState({}, '', cleanUrl.toString());

    if (ownerShopState) {
      state = ownerShopState;
      hasLoadedShop = true;
      renderAll();
      attachRealtimeForCurrentShop();
    }
    showToast('Bem-vindo(a) ao Painel do Dono!', 'success');
  } catch (err) {
    showToast(err?.message || 'Falha na autenticação.', 'error');
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function handleLogout() {
  if (!supabase) return;
  await supabase.auth.signOut();
  sessionUser = null;
  ownerPreviewingAsClient = false;
  role = ROLES.CLIENT;
  await reloadCurrentShop({ barbershopId: state?.shop?.id || null, silent: true });
  renderAll();
  showToast('Sessão encerrada. Exibindo Página Pública do Cliente.', 'info');
}

async function handleToggleQueueOpen() {
  await runAction(ACTIONS.TOGGLE_QUEUE, async () => {
    const nextOpen = !state.shop.isOpen;
    state.shop.isOpen = nextOpen;
    const saved = await saveState(state, supabase);
    if (!saved) {
      state.shop.isOpen = !nextOpen;
      throw new Error('Não foi possível alterar o status da fila no Supabase.');
    }
    await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
    showToast(
      state.shop.isOpen ? 'Fila reaberta para novos clientes.' : 'Fila fechada para novas entradas.',
      state.shop.isOpen ? 'success' : 'warning'
    );
  });
}

async function handleJoinQueueSubmit(e) {
  e.preventDefault();
  await runAction(ACTIONS.JOIN_QUEUE, async () => {
    const nameInput = document.getElementById('queue-customer-name');
    const serviceSelect = document.getElementById('queue-service-select');
    const notesInput = document.getElementById('queue-customer-notes');

    const customerName = nameInput?.value.trim() || '';
    if (!customerName) {
      showToast('Informe o nome para entrar na fila.', 'warning');
      nameInput?.focus();
      return;
    }

    const service = state.services.find((s) => s.id === serviceSelect?.value);
    if (!service) {
      showToast('Selecione um corte/serviço válido.', 'warning');
      return;
    }

    const notes = notesInput?.value.trim() || '';
    const inserted = await joinQueueInDb(supabase, {
      barbershopId: state.shop.id,
      customerName,
      serviceId: service.id,
      notes,
    });

    if (role === ROLES.CLIENT && inserted?.id) {
      clientTickets.push(String(inserted.id));
      saveClientTickets(clientTickets);
    }

    if (nameInput) nameInput.value = '';
    if (notesInput) notesInput.value = '';
    selectedQueueServiceId = service.id;

    await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
    showToast(`${customerName} entrou na fila!`, 'success');
  });
}

async function handleCallCustomer(id) {
  await runAction(ACTIONS.CALL_CUSTOMER, async () => {
    const entry = state.queue.find((q) => q.id === id && q.status === 'waiting');
    if (!entry) return;
    await callCustomerInDb(supabase, id);
    await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
    showToast(`${entry.customerName} foi chamado(a) para a cadeira.`, 'success');
  });
}

async function handleCompleteCustomer(id) {
  await runAction(ACTIONS.COMPLETE_CUSTOMER, async () => {
    const entry = state.queue.find((q) => q.id === id);
    if (!entry) return;
    await completeCustomerInDb(supabase, id);

    if (clientTickets.includes(id)) {
      clientTickets = clientTickets.filter((ticketId) => ticketId !== id);
      saveClientTickets(clientTickets);
    }

    await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
    showToast(`Atendimento de ${entry.customerName} concluído.`, 'success');
  });
}

async function handleRemoveCustomer(id) {
  await runAction(ACTIONS.REMOVE_CUSTOMER, async () => {
    const entry = state.queue.find((q) => q.id === id);
    if (!entry) return;

    pendingConfirmHandler = async () => {
      await runAction(ACTIONS.REMOVE_CUSTOMER, async () => {
        await removeCustomerInDb(supabase, id);
        if (clientTickets.includes(id)) {
          clientTickets = clientTickets.filter((ticketId) => ticketId !== id);
          saveClientTickets(clientTickets);
        }
        closeModal();
        await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
        showToast(`${entry.customerName} foi removido(a) da fila.`, 'info');
      });
    };

    openConfirmModal({
      title: 'Remover da Fila',
      message: `Deseja remover "${entry.customerName}" (${entry.serviceName}) da fila?`,
      confirmLabel: 'Remover',
    });
  });
}

async function handleSaveServiceForm(form) {
  await runAction(ACTIONS.MANAGE_SERVICES, async () => {
    const data = new FormData(form);
    const id = String(data.get('itemId') || '').trim();
    const name = String(data.get('name') || '').trim();
    const category = String(data.get('category') || 'Cabelo');
    const price = Math.max(0, Number(data.get('price')) || 0);
    const durationMin = Math.max(5, Math.min(240, Math.round(Number(data.get('durationMin')) || 30)));
    const description = String(data.get('description') || '').trim();

    if (!name) {
      showToast('Informe o nome do corte.', 'warning');
      return;
    }

    if (id) {
      await updateServiceInDb(supabase, id, { name, category, price, durationMin, description });
      showToast('Corte atualizado com sucesso.', 'success');
    } else {
      const created = await createServiceInDb(supabase, state.shop.id, {
        name,
        category,
        price,
        durationMin,
        description,
      });
      if (!selectedQueueServiceId && created?.id) {
        selectedQueueServiceId = String(created.id);
      }
      showToast('Novo corte adicionado.', 'success');
    }

    closeModal();
    await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
  });
}

async function handleDeleteService(id) {
  await runAction(ACTIONS.MANAGE_SERVICES, async () => {
    const service = state.services.find((s) => s.id === id);
    if (!service) return;

    pendingConfirmHandler = async () => {
      await runAction(ACTIONS.MANAGE_SERVICES, async () => {
        await deleteServiceInDb(supabase, id);
        if (selectedQueueServiceId === id) {
          selectedQueueServiceId = '';
        }
        closeModal();
        await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
        showToast(`Corte "${service.name}" excluído.`, 'info');
      });
    };

    openConfirmModal({
      title: 'Excluir Corte',
      message: `Tem certeza que deseja excluir "${service.name}" da lista de cortes?`,
      confirmLabel: 'Excluir',
    });
  });
}

async function handleSaveProductForm(form) {
  await runAction(ACTIONS.MANAGE_PRODUCTS, async () => {
    const data = new FormData(form);
    const id = String(data.get('itemId') || '').trim();
    const name = String(data.get('name') || '').trim();
    const category = String(data.get('category') || 'Finalizadores');
    const price = Math.max(0, Number(data.get('price')) || 0);
    const availability = String(data.get('availability') || 'in_stock');
    const description = String(data.get('description') || '').trim();

    if (!name) {
      showToast('Informe o nome do produto.', 'warning');
      return;
    }

    if (id) {
      await updateProductInDb(supabase, id, { name, category, price, availability, description });
      showToast('Produto atualizado com sucesso.', 'success');
    } else {
      await createProductInDb(supabase, state.shop.id, {
        name,
        category,
        price,
        availability,
        description,
      });
      showToast('Novo produto adicionado.', 'success');
    }

    closeModal();
    await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
  });
}

async function handleDeleteProduct(id) {
  await runAction(ACTIONS.MANAGE_PRODUCTS, async () => {
    const product = state.products.find((p) => p.id === id);
    if (!product) return;

    pendingConfirmHandler = async () => {
      await runAction(ACTIONS.MANAGE_PRODUCTS, async () => {
        await deleteProductInDb(supabase, id);
        closeModal();
        await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
        showToast(`Produto "${product.name}" excluído.`, 'info');
      });
    };

    openConfirmModal({
      title: 'Excluir Produto',
      message: `Tem certeza que deseja excluir "${product.name}"?`,
      confirmLabel: 'Excluir',
    });
  });
}

async function handleCustomizeFormSubmit(form) {
  await runAction(ACTIONS.UPDATE_SHOP, async () => {
    const data = new FormData(form);
    const name = String(data.get('name') || '').trim();
    if (!name) {
      showToast('O nome da barbearia não pode ficar vazio.', 'warning');
      return;
    }

    state.shop.name = name;
    state.shop.hours = String(data.get('hours') || '').trim();
    state.shop.slogan = String(data.get('slogan') || '').trim();
    state.shop.address = String(data.get('address') || '').trim();
    state.shop.phone = String(data.get('phone') || '').trim();
    state.shop.barbersCount = Math.min(20, Math.max(1, Math.floor(Number(data.get('barbersCount')) || 1)));
    state.shop.isOpen = String(data.get('isOpen')) === 'true';
    state.shop.showProducts = Boolean(data.get('showProducts'));

    const ok = await saveState(state, supabase);
    if (!ok) {
      throw new Error('Não foi possível salvar as configurações no Supabase.');
    }
    await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
    showToast('Personalização salva com sucesso!', 'success');
  });
}

async function handleAvatarUpload(file) {
  if (!file) return;
  await runAction(ACTIONS.UPDATE_SHOP, async () => {
    const blob = await processAvatarBlob(file, 256);
    await uploadShopLogoToStorage(supabase, state.shop.id, blob);
    await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
    showToast('Ícone enviado ao Supabase Storage com sucesso!', 'success');
  });
}

async function handleStartSubscriptionCheckout(plan) {
  await runAction(ACTIONS.MANAGE_BILLING, async () => {
    billingBusy = true;
    renderAll();
    try {
      const result = await startStripeCheckout(supabase, { plan });
      if (result.sandboxSimulated) {
        await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
        showToast(
          `Assinatura (${plan === 'yearly' ? 'Anual' : 'Mensal'}) ativada em modo Sandbox!`,
          'success'
        );
        return;
      }
      window.location.assign(result.url);
    } finally {
      billingBusy = false;
      renderAll();
    }
  });
}

async function handleOpenBillingPortal() {
  await runAction(ACTIONS.MANAGE_BILLING, async () => {
    billingBusy = true;
    renderAll();
    try {
      const result = await openStripeCustomerPortal(supabase);
      if (result.sandboxSimulated) {
        showToast(
          'Portal Stripe simulado no Sandbox. Conecte as Edge Functions do Supabase para abrir o Stripe Customer Portal real.',
          'info'
        );
        return;
      }
      window.location.assign(result.url);
    } finally {
      billingBusy = false;
      renderAll();
    }
  });
}

function checkCheckoutReturnParams() {
  const url = new URL(window.location.href);
  const checkoutParam = url.searchParams.get('checkout');
  if (!checkoutParam) return;

  url.searchParams.delete('checkout');
  window.history.replaceState({}, '', url.toString());

  if (checkoutParam === 'success') {
    showToast('Pagamento confirmado no Stripe! Sincronizando status da assinatura...', 'success');
  } else if (checkoutParam === 'canceled') {
    showToast('Checkout do Stripe cancelado.', 'info');
  }
}

function bindEvents() {
  // Top bar delegated events
  document.getElementById('top-auth-controls')?.addEventListener('click', async (e) => {
    const target = e.target;

    if (target.closest('#btn-open-auth-modal')) {
      openAuthModal({ mode: 'login', isSandbox: Boolean(supabase?.isSandbox) });
      return;
    }
    if (target.closest('#btn-owner-logout')) {
      await handleLogout();
      return;
    }
    if (target.closest('#btn-role-owner')) {
      setOwnerViewMode(ROLES.OWNER);
      return;
    }
    if (target.closest('#btn-role-client')) {
      setOwnerViewMode(ROLES.CLIENT);
      return;
    }
    if (target.closest('#btn-go-my-shop')) {
      const cleanUrl = new URL(window.location.href);
      if (cleanUrl.pathname.startsWith('/b/')) {
        cleanUrl.pathname = '/';
      }
      cleanUrl.searchParams.delete('slug');
      cleanUrl.searchParams.delete('barbearia');
      window.history.replaceState({}, '', cleanUrl.toString());
      ownerPreviewingAsClient = false;
      await reloadCurrentShop({ slug: null, ownerId: sessionUser?.id || null });
      return;
    }
    if (target.closest('#btn-share-link')) {
      openShareModal({
        shopName: state.shop.name,
        shareUrl: buildPublicShareUrl(),
        isAuthenticatedOwner: isAuthenticatedShopOwner(),
      });
    }
  });

  // Avatar file input (shared by avatar camera button & customize tab button)
  const avatarInput = document.getElementById('avatar-file-input');
  document.getElementById('btn-avatar-quick-upload')?.addEventListener('click', () => {
    avatarInput?.click();
  });

  avatarInput?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (file) {
      await handleAvatarUpload(file);
      e.target.value = '';
    }
  });

  // Main tab switching
  document.getElementById('main-tabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn) return;
    const nextTab = btn.dataset.tab;
    if (!nextTab) return;
    if (
      role === ROLES.CLIENT &&
      (nextTab === 'customize' || (nextTab === 'products' && !state.shop.showProducts))
    ) {
      return;
    }
    activeTab = nextTab;
    renderTabs({
      role,
      activeTab,
      showProducts: state.shop.showProducts,
      waitingCount: state.queue.filter((q) => q.status === 'waiting').length,
    });
  });

  // Join queue form & live preview change
  document.getElementById('queue-join-form')?.addEventListener('submit', handleJoinQueueSubmit);
  document.getElementById('queue-service-select')?.addEventListener('change', (e) => {
    selectedQueueServiceId = e.target.value;
    const schedule = computeQueueSchedule(state.queue, state.shop.barbersCount, Date.now());
    const service = state.services.find((s) => s.id === selectedQueueServiceId) || null;
    renderQueuePreview({ schedule, service });
  });

  // Delegated clicks inside main content
  document.querySelector('main')?.addEventListener('click', async (e) => {
    const target = e.target;

    if (target.closest('#btn-activate-sandbox')) {
      const url = new URL(window.location.href);
      url.searchParams.set('sandbox', '1');
      window.history.replaceState({}, '', url.toString());
      resetSupabaseClientCache();
      await bootstrapSupabaseApp();
      showToast('Modo Sandbox Local ativado!', 'success');
      return;
    }

    if (target.closest('#btn-empty-open-auth')) {
      openAuthModal({ mode: 'signup', isSandbox: Boolean(supabase?.isSandbox) });
      return;
    }

    if (target.closest('#btn-retry-connection')) {
      await reloadCurrentShop({ barbershopId: state?.shop?.id || null });
      return;
    }

    if (target.closest('#btn-toggle-queue-open') || target.closest('#btn-banner-reopen-queue')) {
      await handleToggleQueueOpen();
      return;
    }

    if (target.closest('#btn-customize-upload-avatar')) {
      avatarInput?.click();
      return;
    }

    if (target.closest('#btn-customize-reset-avatar')) {
      await runAction(ACTIONS.UPDATE_SHOP, async () => {
        await clearShopLogoInDb(supabase, state.shop.id);
        await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
        showToast('Ícone padrão restaurado.', 'info');
      });
      return;
    }

    if (target.closest('#btn-toggle-products-visibility')) {
      await runAction(ACTIONS.UPDATE_SHOP, async () => {
        state.shop.showProducts = !state.shop.showProducts;
        const ok = await saveState(state, supabase);
        if (!ok) {
          state.shop.showProducts = !state.shop.showProducts;
          throw new Error('Falha ao atualizar exibição da aba Produtos.');
        }
        await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
        showToast(
          state.shop.showProducts
            ? 'Aba Produtos agora está visível para clientes.'
            : 'Aba Produtos oculta para clientes.',
          'info'
        );
      });
      return;
    }

    const swatchBtn = target.closest('button[data-accent-color]');
    if (swatchBtn) {
      const colorId = swatchBtn.dataset.accentColor;
      if (ACCENT_PALETTE[colorId]) {
        await runAction(ACTIONS.UPDATE_SHOP, async () => {
          const prevColor = state.shop.accentColor;
          state.shop.accentColor = colorId;
          applyBrandTheme(colorId);
          const ok = await saveState(state, supabase);
          if (!ok) {
            state.shop.accentColor = prevColor;
            applyBrandTheme(prevColor);
            throw new Error('Falha ao salvar cor da marca.');
          }
          await reloadCurrentShop({ barbershopId: state.shop.id, silent: true });
        });
      }
      return;
    }

    const catBtn = target.closest('button[data-service-category]');
    if (catBtn) {
      selectedServiceCategory = catBtn.dataset.serviceCategory || 'Todos';
      renderServicesTab({
        services: state.services,
        selectedCategory: selectedServiceCategory,
        role,
        isOpen: state.shop.isOpen,
        subscriptionActive: isSubscriptionActive(state.shop),
      });
      return;
    }

    const actionBtn = target.closest('button[data-action]');
    if (!actionBtn) return;

    const action = actionBtn.dataset.action;
    const id = actionBtn.dataset.id;

    switch (action) {
      case 'subscribe-monthly':
        await handleStartSubscriptionCheckout('monthly');
        break;
      case 'subscribe-yearly':
        await handleStartSubscriptionCheckout('yearly');
        break;
      case 'manage-billing':
        await handleOpenBillingPortal();
        break;
      case 'call-queue':
        await handleCallCustomer(id);
        break;
      case 'complete-queue':
        await handleCompleteCustomer(id);
        break;
      case 'remove-queue':
        await handleRemoveCustomer(id);
        break;
      case 'quick-join-service': {
        if (!state.shop.isOpen || !isSubscriptionActive(state.shop)) {
          showToast('A fila está indisponível para novas entradas no momento.', 'warning');
          return;
        }
        selectedQueueServiceId = id;
        activeTab = 'queue';
        renderAll();
        const joinSection = document.getElementById('queue-join-section');
        joinSection?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        document.getElementById('queue-customer-name')?.focus();
        break;
      }
      case 'new-service':
        await runAction(ACTIONS.MANAGE_SERVICES, async () => openServiceModal(null));
        break;
      case 'edit-service':
        await runAction(ACTIONS.MANAGE_SERVICES, async () => {
          const srv = state.services.find((s) => s.id === id);
          if (srv) openServiceModal(srv);
        });
        break;
      case 'delete-service':
        await handleDeleteService(id);
        break;
      case 'new-product':
        await runAction(ACTIONS.MANAGE_PRODUCTS, async () => openProductModal(null));
        break;
      case 'edit-product':
        await runAction(ACTIONS.MANAGE_PRODUCTS, async () => {
          const prd = state.products.find((p) => p.id === id);
          if (prd) openProductModal(prd);
        });
        break;
      case 'delete-product':
        await handleDeleteProduct(id);
        break;
      default:
        break;
    }
  });

  // Customize form submission
  document.getElementById('tab-panel-customize')?.addEventListener('submit', async (e) => {
    if (e.target.getAttribute?.('id') === 'customize-shop-form') {
      e.preventDefault();
      await handleCustomizeFormSubmit(e.target);
    }
  });

  // Modal interactions
  const modalBackdrop = document.getElementById('modal-backdrop');
  modalBackdrop?.addEventListener('click', async (e) => {
    if (e.target === modalBackdrop || e.target.closest('[data-modal-close]')) {
      pendingConfirmHandler = null;
      closeModal();
      return;
    }

    const authSwitchBtn = e.target.closest('button[data-auth-switch]');
    if (authSwitchBtn) {
      openAuthModal({
        mode: authSwitchBtn.dataset.authSwitch || 'login',
        isSandbox: Boolean(supabase?.isSandbox),
      });
      return;
    }

    if (e.target.closest('#btn-confirm-modal-action')) {
      if (typeof pendingConfirmHandler === 'function') {
        const handler = pendingConfirmHandler;
        pendingConfirmHandler = null;
        await handler();
      }
      return;
    }

    if (e.target.closest('#btn-copy-share-url')) {
      const input = document.getElementById('share-url-input');
      const urlText = input?.value || buildPublicShareUrl();
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard
          .writeText(urlText)
          .then(() => showToast('Link público copiado!', 'success'))
          .catch(() => {
            input?.select();
            document.execCommand?.('copy');
            showToast('Link público copiado!', 'success');
          });
      } else {
        input?.select();
        document.execCommand?.('copy');
        showToast('Link público copiado!', 'success');
      }
      return;
    }

    if (e.target.closest('#btn-preview-client-mode')) {
      closeModal();
      setOwnerViewMode(ROLES.CLIENT);
    }
  });

  modalBackdrop?.addEventListener('submit', async (e) => {
    const formId = e.target.getAttribute?.('id');
    if (formId === 'modal-auth-form') {
      e.preventDefault();
      await handleAuthFormSubmit(e.target);
    } else if (formId === 'modal-service-form') {
      e.preventDefault();
      await handleSaveServiceForm(e.target);
    } else if (formId === 'modal-product-form') {
      e.preventDefault();
      await handleSaveProductForm(e.target);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      pendingConfirmHandler = null;
      closeModal();
    }
  });

  window.addEventListener('offline', () => {
    isBrowserOnline = false;
    needsRealtimeResync = true;
    renderRealtimeStatus(lastRealtimeStatus, { isOnline: false });
  });

  window.addEventListener('online', async () => {
    isBrowserOnline = true;
    renderRealtimeStatus(lastRealtimeStatus, { isOnline: true });
    if (supabase) {
      needsRealtimeResync = false;
      currentRealtimeShopId = null;
      await reloadCurrentShop({ barbershopId: hasLoadedShop ? state?.shop?.id : null, silent: true });
    }
  });
}

async function bootstrapSupabaseApp() {
  const allowSandbox = isSandboxRequested();
  supabase = getSupabaseClient({ allowSandbox });

  if (!supabase && !isSupabaseConfigured()) {
    hasLoadedShop = false;
    renderTopAuthControls({
      role: ROLES.CLIENT,
      isAuthenticatedOwner: false,
      sessionUser: null,
      hasShop: false,
    });
    renderAppStateScreen({ mode: 'unconfigured' });
    return;
  }

  const { data: sessionData } = await supabase.auth.getSession();
  sessionUser = sessionData?.session?.user || null;

  supabase.auth.onAuthStateChange((_event, nextSession) => {
    sessionUser = nextSession?.user || null;
  });

  await reloadCurrentShop();
  checkCheckoutReturnParams();
}

async function init() {
  bindEvents();
  await bootstrapSupabaseApp();
  setInterval(refreshLiveEstimates, 15_000);
}

init();
