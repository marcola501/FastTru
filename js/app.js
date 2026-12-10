import { ACCENT_PALETTE } from './constants.js';
import { processAvatarFile } from './imageUtils.js';
import { computeQueueSchedule, slugify } from './queueAlgorithm.js';
import { ACTIONS, ROLES, assertPermission } from './rbac.js';
import {
  loadClientTickets,
  loadState,
  saveClientTickets,
  saveState,
} from './storage.js';
import {
  applyBrandTheme,
  closeModal,
  openConfirmModal,
  openProductModal,
  openServiceModal,
  openShareModal,
  renderCustomizeTab,
  renderOwnerQueueBar,
  renderProductsTab,
  renderQueueFormState,
  renderQueueLists,
  renderQueuePreview,
  renderRoleSwitch,
  renderServicesTab,
  renderShopHeader,
  renderTabs,
  showToast,
} from './ui.js';

let state = loadState();
let clientTickets = loadClientTickets();

const initialParams = new URLSearchParams(window.location.search);
let role = initialParams.get('modo') === 'cliente' ? ROLES.CLIENT : ROLES.OWNER;
let activeTab = 'queue';
let selectedServiceCategory = 'Todos';
let selectedQueueServiceId = state.services[0]?.id || '';
let pendingConfirmHandler = null;

function generateId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function buildPublicShareUrl() {
  const url = new URL(window.location.href);
  url.searchParams.set('barbearia', slugify(state.shop.name));
  url.searchParams.set('modo', 'cliente');
  return url.toString();
}

function syncDocumentMetadata() {
  document.title = `${state.shop.name} — BarberQueue`;
  applyBrandTheme(state.shop.accentColor);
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
  ensureValidActiveTab();
  syncDocumentMetadata();

  const now = Date.now();
  const schedule = computeQueueSchedule(state.queue, state.shop.barbersCount, now);

  renderRoleSwitch(role);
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
  renderQueueLists({ schedule, role, clientTickets });
  renderServicesTab({
    services: state.services,
    selectedCategory: selectedServiceCategory,
    role,
    isOpen: state.shop.isOpen,
  });
  renderCustomizeTab({ shop: state.shop, role });
  renderProductsTab({ products: state.products, shop: state.shop, role });
}

/**
 * Refreshes live clock times, remaining chair minutes, and previews
 * without touching form inputs or tab panels.
 */
function refreshLiveEstimates() {
  const now = Date.now();
  const schedule = computeQueueSchedule(state.queue, state.shop.barbersCount, now);

  renderShopHeader({ shop: state.shop, schedule, role });
  renderQueueLists({ schedule, role, clientTickets });

  const serviceSelect = document.getElementById('queue-service-select');
  const serviceId = serviceSelect?.value || selectedQueueServiceId;
  const service = state.services.find((s) => s.id === serviceId) || state.services[0] || null;
  renderQueuePreview({ schedule, service });
}

function persistAndRender() {
  const ok = saveState(state);
  if (!ok) {
    showToast('Aviso: armazenamento local cheio ou indisponível; alterações mantidas na sessão.', 'warning');
  }
  renderAll();
}

function setRole(newRole) {
  if (newRole !== ROLES.OWNER && newRole !== ROLES.CLIENT) return;
  if (role === newRole) return;
  role = newRole;
  closeModal();
  renderAll();
  showToast(
    role === ROLES.CLIENT
      ? 'Visualizando Página Pública do Cliente (somente leitura).'
      : 'Modo Painel do Dono ativado.',
    'info'
  );
}

function runAction(action, fn) {
  try {
    assertPermission(role, action, { isOpen: state.shop.isOpen });
    fn();
  } catch (err) {
    showToast(err?.message || 'Não foi possível executar esta ação.', 'error');
  }
}

function handleToggleQueueOpen() {
  runAction(ACTIONS.TOGGLE_QUEUE, () => {
    state.shop.isOpen = !state.shop.isOpen;
    persistAndRender();
    showToast(
      state.shop.isOpen ? 'Fila reaberta para novos clientes.' : 'Fila fechada para novas entradas.',
      state.shop.isOpen ? 'success' : 'warning'
    );
  });
}

function handleJoinQueueSubmit(e) {
  e.preventDefault();
  runAction(ACTIONS.JOIN_QUEUE, () => {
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
    const entry = {
      id: generateId('q'),
      customerName,
      serviceId: service.id,
      serviceName: service.name,
      price: service.price,
      durationMin: service.durationMin,
      notes,
      status: 'waiting',
      joinedAt: Date.now(),
      startedAt: null,
    };

    state.queue.push(entry);

    if (role === ROLES.CLIENT) {
      clientTickets.push(entry.id);
      saveClientTickets(clientTickets);
    }

    if (nameInput) nameInput.value = '';
    if (notesInput) notesInput.value = '';
    selectedQueueServiceId = service.id;

    persistAndRender();
    showToast(`${customerName} entrou na fila!`, 'success');
  });
}

function handleCallCustomer(id) {
  runAction(ACTIONS.CALL_CUSTOMER, () => {
    const entry = state.queue.find((q) => q.id === id && q.status === 'waiting');
    if (!entry) return;
    entry.status = 'in_service';
    entry.startedAt = Date.now();
    persistAndRender();
    showToast(`${entry.customerName} foi chamado(a) para a cadeira.`, 'success');
  });
}

function handleCompleteCustomer(id) {
  runAction(ACTIONS.COMPLETE_CUSTOMER, () => {
    const idx = state.queue.findIndex((q) => q.id === id);
    if (idx === -1) return;
    const [removed] = state.queue.splice(idx, 1);
    state.stats.completedToday += 1;
    state.stats.revenueToday += Number(removed.price) || 0;

    if (clientTickets.includes(id)) {
      clientTickets = clientTickets.filter((ticketId) => ticketId !== id);
      saveClientTickets(clientTickets);
    }

    persistAndRender();
    showToast(`Atendimento de ${removed.customerName} concluído.`, 'success');
  });
}

function handleRemoveCustomer(id) {
  runAction(ACTIONS.REMOVE_CUSTOMER, () => {
    const entry = state.queue.find((q) => q.id === id);
    if (!entry) return;

    pendingConfirmHandler = () => {
      runAction(ACTIONS.REMOVE_CUSTOMER, () => {
        state.queue = state.queue.filter((q) => q.id !== id);
        if (clientTickets.includes(id)) {
          clientTickets = clientTickets.filter((ticketId) => ticketId !== id);
          saveClientTickets(clientTickets);
        }
        closeModal();
        persistAndRender();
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

function handleSaveServiceForm(form) {
  runAction(ACTIONS.MANAGE_SERVICES, () => {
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
      const existing = state.services.find((s) => s.id === id);
      if (existing) {
        existing.name = name;
        existing.category = category;
        existing.price = price;
        existing.durationMin = durationMin;
        existing.description = description;
      }
      showToast('Corte atualizado com sucesso.', 'success');
    } else {
      const newService = {
        id: generateId('srv'),
        name,
        category,
        price,
        durationMin,
        description,
      };
      state.services.push(newService);
      if (!selectedQueueServiceId) {
        selectedQueueServiceId = newService.id;
      }
      showToast('Novo corte adicionado.', 'success');
    }

    closeModal();
    persistAndRender();
  });
}

function handleDeleteService(id) {
  runAction(ACTIONS.MANAGE_SERVICES, () => {
    const service = state.services.find((s) => s.id === id);
    if (!service) return;

    pendingConfirmHandler = () => {
      runAction(ACTIONS.MANAGE_SERVICES, () => {
        state.services = state.services.filter((s) => s.id !== id);
        if (selectedQueueServiceId === id) {
          selectedQueueServiceId = state.services[0]?.id || '';
        }
        closeModal();
        persistAndRender();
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

function handleSaveProductForm(form) {
  runAction(ACTIONS.MANAGE_PRODUCTS, () => {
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
      const existing = state.products.find((p) => p.id === id);
      if (existing) {
        existing.name = name;
        existing.category = category;
        existing.price = price;
        existing.availability = availability;
        existing.description = description;
      }
      showToast('Produto atualizado com sucesso.', 'success');
    } else {
      state.products.push({
        id: generateId('prd'),
        name,
        category,
        price,
        availability,
        description,
      });
      showToast('Novo produto adicionado.', 'success');
    }

    closeModal();
    persistAndRender();
  });
}

function handleDeleteProduct(id) {
  runAction(ACTIONS.MANAGE_PRODUCTS, () => {
    const product = state.products.find((p) => p.id === id);
    if (!product) return;

    pendingConfirmHandler = () => {
      runAction(ACTIONS.MANAGE_PRODUCTS, () => {
        state.products = state.products.filter((p) => p.id !== id);
        closeModal();
        persistAndRender();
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

function handleCustomizeFormSubmit(form) {
  runAction(ACTIONS.UPDATE_SHOP, () => {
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

    persistAndRender();
    showToast('Personalização salva com sucesso!', 'success');
  });
}

async function handleAvatarUpload(file) {
  if (!file) return;
  try {
    assertPermission(role, ACTIONS.UPDATE_SHOP, { isOpen: state.shop.isOpen });
    const dataUrl = await processAvatarFile(file, 256);
    state.shop.avatarDataUrl = dataUrl;
    persistAndRender();
    showToast('Ícone da barbearia atualizado!', 'success');
  } catch (err) {
    showToast(err?.message || 'Erro ao atualizar ícone.', 'error');
  }
}

function bindEvents() {
  document.getElementById('btn-role-owner')?.addEventListener('click', () => setRole(ROLES.OWNER));
  document.getElementById('btn-role-client')?.addEventListener('click', () => setRole(ROLES.CLIENT));

  document.getElementById('btn-share-link')?.addEventListener('click', () => {
    openShareModal({
      shopName: state.shop.name,
      shareUrl: buildPublicShareUrl(),
    });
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
    if (role === ROLES.CLIENT && (nextTab === 'customize' || (nextTab === 'products' && !state.shop.showProducts))) {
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
  document.querySelector('main')?.addEventListener('click', (e) => {
    const target = e.target;

    if (target.closest('#btn-toggle-queue-open') || target.closest('#btn-banner-reopen-queue')) {
      handleToggleQueueOpen();
      return;
    }

    if (target.closest('#btn-customize-upload-avatar')) {
      avatarInput?.click();
      return;
    }

    if (target.closest('#btn-customize-reset-avatar')) {
      runAction(ACTIONS.UPDATE_SHOP, () => {
        state.shop.avatarDataUrl = null;
        persistAndRender();
        showToast('Ícone padrão restaurado.', 'info');
      });
      return;
    }

    if (target.closest('#btn-toggle-products-visibility')) {
      runAction(ACTIONS.UPDATE_SHOP, () => {
        state.shop.showProducts = !state.shop.showProducts;
        persistAndRender();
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
        runAction(ACTIONS.UPDATE_SHOP, () => {
          state.shop.accentColor = colorId;
          persistAndRender();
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
      });
      return;
    }

    const actionBtn = target.closest('button[data-action]');
    if (!actionBtn) return;

    const action = actionBtn.dataset.action;
    const id = actionBtn.dataset.id;

    switch (action) {
      case 'call-queue':
        handleCallCustomer(id);
        break;
      case 'complete-queue':
        handleCompleteCustomer(id);
        break;
      case 'remove-queue':
        handleRemoveCustomer(id);
        break;
      case 'quick-join-service': {
        if (!state.shop.isOpen) {
          showToast('A fila está fechada no momento.', 'warning');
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
        runAction(ACTIONS.MANAGE_SERVICES, () => openServiceModal(null));
        break;
      case 'edit-service':
        runAction(ACTIONS.MANAGE_SERVICES, () => {
          const srv = state.services.find((s) => s.id === id);
          if (srv) openServiceModal(srv);
        });
        break;
      case 'delete-service':
        handleDeleteService(id);
        break;
      case 'new-product':
        runAction(ACTIONS.MANAGE_PRODUCTS, () => openProductModal(null));
        break;
      case 'edit-product':
        runAction(ACTIONS.MANAGE_PRODUCTS, () => {
          const prd = state.products.find((p) => p.id === id);
          if (prd) openProductModal(prd);
        });
        break;
      case 'delete-product':
        handleDeleteProduct(id);
        break;
      default:
        break;
    }
  });

  // Customize form submission
  document.getElementById('tab-panel-customize')?.addEventListener('submit', (e) => {
    if (e.target.getAttribute?.('id') === 'customize-shop-form') {
      e.preventDefault();
      handleCustomizeFormSubmit(e.target);
    }
  });

  // Modal interactions
  const modalBackdrop = document.getElementById('modal-backdrop');
  modalBackdrop?.addEventListener('click', (e) => {
    if (e.target === modalBackdrop || e.target.closest('[data-modal-close]')) {
      pendingConfirmHandler = null;
      closeModal();
      return;
    }

    if (e.target.closest('#btn-confirm-modal-action')) {
      if (typeof pendingConfirmHandler === 'function') {
        const handler = pendingConfirmHandler;
        pendingConfirmHandler = null;
        handler();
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
      setRole(ROLES.CLIENT);
    }
  });

  modalBackdrop?.addEventListener('submit', (e) => {
    const formId = e.target.getAttribute?.('id');
    if (formId === 'modal-service-form') {
      e.preventDefault();
      handleSaveServiceForm(e.target);
    } else if (formId === 'modal-product-form') {
      e.preventDefault();
      handleSaveProductForm(e.target);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      pendingConfirmHandler = null;
      closeModal();
    }
  });
}

function init() {
  renderAll();
  bindEvents();
  setInterval(refreshLiveEstimates, 15_000);
}

init();
