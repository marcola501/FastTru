import { getSubscriptionDisplay, isSubscriptionActive } from './billing.js';
import {
  ACCENT_PALETTE,
  DEFAULT_AVATAR_SVG_DATA_URL,
  PRODUCT_AVAILABILITY,
  PRODUCT_CATEGORIES,
  SERVICE_CATEGORIES,
} from './constants.js';
import { renderLucideIcons } from './icons.js';
import {
  formatClock,
  formatCurrencyBRL,
  formatWaitLabel,
  previewNewEntry,
} from './queueAlgorithm.js';
import { ROLES } from './rbac.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function refreshIcons() {
  if (typeof document !== 'undefined') {
    renderLucideIcons(document);
  }
}

export function applyBrandTheme(accentColorId) {
  const palette = ACCENT_PALETTE[accentColorId] || ACCENT_PALETTE.amber;
  const root = document.documentElement;
  root.style.setProperty('--brand-accent', palette.hex);
  root.style.setProperty('--brand-accent-rgb', palette.rgb);
}

export function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const styles = {
    success: 'border-emerald-500/35 bg-[#12201b] text-emerald-100',
    error: 'border-rose-500/35 bg-[#231418] text-rose-100',
    warning: 'border-amber-500/35 bg-[#221c12] text-amber-100',
    info: 'border-white/15 bg-[#181b22] text-zinc-100',
  };

  const icons = {
    success: 'check-circle-2',
    error: 'alert-circle',
    warning: 'alert-triangle',
    info: 'info',
  };

  const iconColors = {
    success: 'text-emerald-400',
    error: 'text-rose-400',
    warning: 'text-amber-400',
    info: 'text-brand',
  };

  const toast = document.createElement('div');
  toast.className = `animate-toast pointer-events-auto flex items-start gap-2.5 rounded-xl border px-4 py-3 text-xs font-medium shadow-xl ${styles[type] || styles.info}`;
  toast.innerHTML = `
    <i data-lucide="${icons[type] || icons.info}" class="mt-0.5 h-4 w-4 shrink-0 ${iconColors[type] || iconColors.info}"></i>
    <span class="leading-relaxed">${escapeHtml(message)}</span>
  `;

  container.appendChild(toast);
  refreshIcons();

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(6px)';
    toast.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => toast.remove(), 200);
  }, 3400);
}

export function renderEnvBanner({ isSandbox = false }) {
  const banner = document.getElementById('env-status-banner');
  if (!banner) return;

  if (!isSandbox) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
      <div class="flex items-center gap-2">
        <i data-lucide="info" class="h-4 w-4 shrink-0 text-amber-400"></i>
        <span>
          <strong>Modo Sandbox Local:</strong> emulando Supabase Auth, Postgres (RLS), Storage, Realtime e Stripe Test Mode. Configure <code>js/config.js</code> para conectar ao Supabase em nuvem.
        </span>
      </div>
      <button
        id="btn-exit-sandbox"
        type="button"
        class="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-100 transition hover:bg-amber-500/25"
      >
        <i data-lucide="log-out" class="h-3.5 w-3.5"></i>
        <span>Sair do Sandbox</span>
      </button>
    </div>
  `;
  refreshIcons();
}

export function renderRealtimeStatus(status, { isOnline = true } = {}) {
  const pill = document.getElementById('realtime-status-pill');
  if (!pill) return;

  if (!isOnline) {
    pill.className =
      'inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-2.5 py-0.5 text-[10px] font-medium text-rose-200';
    pill.innerHTML = `
      <span class="h-1.5 w-1.5 rounded-full bg-rose-400"></span>
      <span>Sem conexão · reconectando</span>
    `;
    return;
  }

  if (status === 'SUBSCRIBED') {
    pill.className =
      'inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-medium text-emerald-300';
    pill.innerHTML = `
      <span class="h-1.5 w-1.5 rounded-full bg-emerald-400"></span>
      <span>Ao vivo</span>
    `;
    return;
  }

  if (status === 'RECONNECTING' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
    pill.className =
      'inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[10px] font-medium text-amber-200';
    pill.innerHTML = `
      <span class="h-1.5 w-1.5 rounded-full bg-amber-400"></span>
      <span>Reconectando...</span>
    `;
    return;
  }

  pill.className =
    'hidden items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-medium text-emerald-300';
}

export function renderAppStateScreen({
  mode = null,
  slug = '',
  shopName = '',
  isSandbox = false,
  showSandboxButton = false,
} = {}) {
  const screenEl = document.getElementById('app-state-screen');
  const shellEl = document.getElementById('app-main-shell');
  if (!screenEl || !shellEl) return;

  if (!mode) {
    screenEl.classList.add('hidden');
    screenEl.innerHTML = '';
    shellEl.classList.remove('hidden');
    return;
  }

  shellEl.classList.add('hidden');
  screenEl.classList.remove('hidden');

  if (mode === 'loading') {
    screenEl.innerHTML = `
      <div class="rounded-2xl border border-white/10 bg-[#14161b] p-8 text-center">
        <p class="text-sm font-medium text-zinc-300">Carregando dados da barbearia...</p>
      </div>
    `;
    refreshIcons();
    return;
  }

  if (mode === 'landing') {
    screenEl.innerHTML = `
      <div class="space-y-4 rounded-2xl border border-white/10 bg-[#14161b] p-6 text-center sm:p-8">
        <div class="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-brand/15 text-brand">
          <i data-lucide="scissors" class="h-5 w-5"></i>
        </div>
        <h1 class="font-display text-xl font-bold text-white sm:text-2xl">
          BarberQueue — Fila ao Vivo &amp; Vitrine Digital
        </h1>
        <p class="mx-auto max-w-xl text-xs leading-relaxed text-zinc-300">
          Gerencie a fila da sua barbearia por ordem de chegada com previsão automática por cadeira em tempo real. Clientes acessam diretamente pelo link exclusivo da sua barbearia sem precisar criar conta.
        </p>
        <p class="text-xs text-zinc-400">
          Planos transparentes: <strong class="font-semibold text-white">R$ 25,00/mês</strong> ou <strong class="font-semibold text-brand">R$ 200,00/ano</strong>.
        </p>
        <div class="flex flex-wrap items-center justify-center gap-2.5 pt-2">
          <button
            id="btn-landing-signup"
            type="button"
            class="inline-flex items-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110"
          >
            <i data-lucide="user-plus" class="h-4 w-4"></i>
            <span>Criar Minha Barbearia</span>
          </button>
          <button
            id="btn-landing-login"
            type="button"
            class="inline-flex items-center gap-2 rounded-xl border border-brand/40 bg-brand/10 px-4 py-2.5 text-xs font-semibold text-brand transition hover:bg-brand/20"
          >
            <i data-lucide="log-in" class="h-4 w-4"></i>
            <span>Entrar no Painel do Dono</span>
          </button>
          ${
            isSandbox
              ? `<button
                   id="btn-landing-demo-shop"
                   type="button"
                   class="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-[#1c1f27] px-4 py-2.5 text-xs font-medium text-zinc-200 transition hover:border-white/25 hover:text-white"
                 >
                   <i data-lucide="eye" class="h-4 w-4 text-brand"></i>
                   <span>Ver Barbearia Demo</span>
                 </button>`
              : showSandboxButton
                ? `<button
                     id="btn-activate-sandbox"
                     type="button"
                     class="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-[#1c1f27] px-4 py-2.5 text-xs font-medium text-zinc-200 transition hover:border-white/25 hover:text-white"
                   >
                     <i data-lucide="play" class="h-4 w-4 text-brand"></i>
                     <span>Testar Sandbox Demo</span>
                   </button>`
                : ''
          }
        </div>
      </div>
    `;
    refreshIcons();
    return;
  }

  if (mode === 'unconfigured') {
    screenEl.innerHTML = `
      <div class="space-y-4 rounded-2xl border border-white/10 bg-[#14161b] p-6 sm:p-8">
        <div class="flex items-center gap-3">
          <div class="flex h-10 w-10 items-center justify-center rounded-xl bg-brand/15 text-brand">
            <i data-lucide="shield-check" class="h-5 w-5"></i>
          </div>
          <div>
            <h1 class="font-display text-xl font-bold text-white sm:text-2xl">
              Conecte o Supabase ao BarberQueue
            </h1>
            <p class="text-xs text-zinc-400">
              Preencha <code>supabaseUrl</code> e <code>supabaseAnonKey</code> em <code>js/config.js</code> para operar em produção.
            </p>
          </div>
        </div>

        <p class="text-xs leading-relaxed text-zinc-300">
          Apenas a URL pública e a chave anônima pública devem ser usadas no front-end (chaves privadas do banco e do Stripe ficam restritas aos Secrets das Edge Functions). Para validar agora mesmo os fluxos de login/cadastro do dono, RLS, Realtime, upload de ícone e assinatura Stripe em ambiente local, inicie o modo Sandbox abaixo.
        </p>

        <div class="flex flex-wrap items-center gap-3 pt-2">
          <button
            id="btn-activate-sandbox"
            type="button"
            class="inline-flex items-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110"
          >
            <i data-lucide="play" class="h-4 w-4"></i>
            <span>Testar em Modo Sandbox Local</span>
          </button>
        </div>
      </div>
    `;
    refreshIcons();
    return;
  }

  if (mode === 'unavailable') {
    const label = shopName ? `"${escapeHtml(shopName)}"` : 'esta barbearia';
    screenEl.innerHTML = `
      <div class="space-y-4 rounded-2xl border border-white/10 bg-[#14161b] p-6 text-center sm:p-8">
        <div class="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-white/5 text-zinc-300">
          <i data-lucide="clock" class="h-5 w-5"></i>
        </div>
        <h1 class="font-display text-xl font-bold text-white sm:text-2xl">
          Página indisponível no momento
        </h1>
        <p class="mx-auto max-w-xl text-xs leading-relaxed text-zinc-400">
          O atendimento online de ${label} está temporariamente indisponível no momento. Tente novamente mais tarde ou entre em contato diretamente com o estabelecimento.
        </p>
      </div>
    `;
    refreshIcons();
    return;
  }

  if (mode === 'network_error') {
    screenEl.innerHTML = `
      <div class="space-y-4 rounded-2xl border border-white/10 bg-[#14161b] p-6 text-center sm:p-8">
        <div class="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-300">
          <i data-lucide="wifi-off" class="h-5 w-5"></i>
        </div>
        <h1 class="font-display text-xl font-bold text-white sm:text-2xl">
          Conexão temporariamente indisponível
        </h1>
        <p class="mx-auto max-w-xl text-xs leading-relaxed text-zinc-400">
          Não foi possível sincronizar os dados agora. Assim que a internet voltar, a página será reconectada automaticamente.
        </p>
        <div class="flex justify-center gap-2 pt-2">
          <button
            id="btn-retry-connection"
            type="button"
            class="inline-flex items-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110"
          >
            <i data-lucide="rotate-ccw" class="h-4 w-4"></i>
            <span>Tentar novamente</span>
          </button>
        </div>
      </div>
    `;
    refreshIcons();
    return;
  }

  if (mode === 'not_found') {
    screenEl.innerHTML = `
      <div class="space-y-4 rounded-2xl border border-white/10 bg-[#14161b] p-6 text-center sm:p-8">
        <div class="flex justify-center">
          <span class="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-[11px] font-semibold text-zinc-300">
            404 · Página não localizada
          </span>
        </div>
        <h1 class="font-display text-xl font-bold text-white sm:text-2xl">
          Barbearia não encontrada
        </h1>
        <p class="mx-auto max-w-xl text-xs leading-relaxed text-zinc-400">
          ${
            slug
              ? `Não encontramos nenhuma barbearia com o endereço "${escapeHtml(slug)}". Verifique se o link está correto.`
              : 'Nenhuma barbearia cadastrada ainda neste endereço.'
          }
        </p>
        ${
          slug
            ? `<div class="flex justify-center gap-2 pt-2">
                 <button
                   id="btn-go-home"
                   type="button"
                   class="inline-flex items-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110"
                 >
                   <i data-lucide="rotate-ccw" class="h-4 w-4"></i>
                   <span>Voltar ao início</span>
                 </button>
               </div>`
            : `<div class="flex justify-center gap-2 pt-2">
                 <button
                   id="btn-empty-open-auth"
                   type="button"
                   class="inline-flex items-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110"
                 >
                   <i data-lucide="log-in" class="h-4 w-4"></i>
                   <span>Entrar ou Criar Minha Barbearia</span>
                 </button>
               </div>`
        }
      </div>
    `;
    refreshIcons();
  }
}

export function renderTopAuthControls({
  role,
  isAuthenticatedOwner = false,
  sessionUser = null,
  hasShop = false,
}) {
  const container = document.getElementById('top-auth-controls');
  if (!container) return;

  const activeCls = 'bg-brand text-zinc-950 shadow-sm font-semibold';
  const inactiveCls = 'text-zinc-400 hover:text-white';

  const shareBtnHtml = hasShop
    ? `<button
         id="btn-share-link"
         type="button"
         title="Link Público"
         aria-label="Link Público"
         class="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#14161b] px-2.5 py-2 text-xs font-medium text-zinc-200 transition hover:border-brand/50 hover:text-white sm:px-3"
       >
         <i data-lucide="share-2" class="h-3.5 w-3.5 text-brand"></i>
         <span class="hidden sm:inline">Link Público</span>
       </button>`
    : '';

  if (isAuthenticatedOwner) {
    container.innerHTML = `
      <div
        class="inline-flex rounded-xl border border-white/10 bg-[#14161b] p-1"
        role="group"
        aria-label="Alternar visão do proprietário"
      >
        <button
          id="btn-role-owner"
          type="button"
          class="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition sm:px-3 ${
            role === ROLES.OWNER ? activeCls : inactiveCls
          }"
        >
          <i data-lucide="shield-check" class="h-3.5 w-3.5"></i>
          <span class="sm:hidden">Dono</span>
          <span class="hidden sm:inline">Painel do Dono</span>
        </button>
        <button
          id="btn-role-client"
          type="button"
          class="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition sm:px-3 ${
            role === ROLES.CLIENT ? activeCls : inactiveCls
          }"
        >
          <i data-lucide="eye" class="h-3.5 w-3.5"></i>
          <span class="sm:hidden">Cliente</span>
          <span class="hidden sm:inline">Página do Cliente</span>
        </button>
      </div>

      ${shareBtnHtml}

      <button
        id="btn-owner-logout"
        type="button"
        title="${escapeHtml(sessionUser?.email || 'Sair da conta')}"
        aria-label="Sair da conta"
        class="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#14161b] px-2.5 py-2 text-xs font-medium text-zinc-300 transition hover:border-rose-500/40 hover:text-rose-300 sm:px-3"
      >
        <i data-lucide="log-out" class="h-3.5 w-3.5"></i>
        <span class="hidden sm:inline">Sair</span>
      </button>
    `;
    refreshIcons();
    return;
  }

  if (sessionUser) {
    container.innerHTML = `
      ${
        hasShop
          ? `<span class="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#14161b] px-3 py-2 text-xs font-medium text-zinc-300">
               <i data-lucide="eye" class="h-3.5 w-3.5 text-brand"></i>
               <span>Página do Cliente</span>
             </span>`
          : ''
      }

      <button
        id="btn-go-my-shop"
        type="button"
        class="inline-flex items-center gap-1.5 rounded-xl bg-brand px-3 py-2 text-xs font-semibold text-zinc-950 transition hover:brightness-110"
      >
        <i data-lucide="shield-check" class="h-3.5 w-3.5"></i>
        <span>Minha Barbearia</span>
      </button>

      ${shareBtnHtml}

      <button
        id="btn-owner-logout"
        type="button"
        aria-label="Sair da conta"
        class="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#14161b] px-2.5 py-2 text-xs font-medium text-zinc-300 transition hover:border-rose-500/40 hover:text-rose-300 sm:px-3"
      >
        <i data-lucide="log-out" class="h-3.5 w-3.5"></i>
        <span class="hidden sm:inline">Sair</span>
      </button>
    `;
    refreshIcons();
    return;
  }

  container.innerHTML = `
    ${
      hasShop
        ? `<span class="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#14161b] px-3 py-2 text-xs font-medium text-zinc-300">
             <i data-lucide="eye" class="h-3.5 w-3.5 text-brand"></i>
             <span>Página do Cliente</span>
           </span>`
        : ''
    }

    ${shareBtnHtml}

    <button
      id="btn-open-auth-modal"
      type="button"
      class="inline-flex items-center gap-1.5 rounded-xl border border-brand/40 bg-brand/10 px-3 py-2 text-xs font-semibold text-brand transition hover:bg-brand/20"
    >
      <i data-lucide="log-in" class="h-3.5 w-3.5"></i>
      <span>Área do Dono</span>
    </button>
  `;
  refreshIcons();
}

export function renderSubscriptionGateBanner({ shop, role, billingBusy = false }) {
  const banner = document.getElementById('subscription-gate-banner');
  if (!banner) return;

  const sub = getSubscriptionDisplay(shop);
  if (role !== ROLES.OWNER || sub.active) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="flex flex-col gap-4 rounded-2xl border border-rose-500/35 bg-[#231418] p-5 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex items-start gap-3">
        <i data-lucide="credit-card" class="mt-0.5 h-5 w-5 shrink-0 text-rose-400"></i>
        <div>
          <div class="flex flex-wrap items-center gap-2">
            <p class="text-sm font-semibold text-white">Assinatura necessária para operar a barbearia</p>
            <span class="rounded-full border border-rose-500/35 bg-rose-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-rose-200">
              ${escapeHtml(sub.statusLabel)}
            </span>
          </div>
          <p class="mt-1 text-xs leading-relaxed text-rose-200/80">
            Enquanto a assinatura estiver inativa ou cancelada, a fila pública e as edições administrativas ficam bloqueadas. Escolha um plano via Stripe Checkout para liberar imediatamente.
          </p>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2 shrink-0">
        <button
          type="button"
          data-action="subscribe-monthly"
          ${billingBusy ? 'disabled' : ''}
          class="inline-flex items-center gap-1.5 rounded-xl bg-brand px-3.5 py-2 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <i data-lucide="credit-card" class="h-3.5 w-3.5"></i>
          <span>Assinar Mensal (R$ 25/mês)</span>
        </button>
        <button
          type="button"
          data-action="subscribe-yearly"
          ${billingBusy ? 'disabled' : ''}
          class="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-[#14161b] px-3.5 py-2 text-xs font-semibold text-white transition hover:border-brand/50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <i data-lucide="sparkles" class="h-3.5 w-3.5 text-brand"></i>
          <span>Assinar Anual (R$ 200/ano)</span>
        </button>
        ${
          sub.hasStripeCustomer
            ? `<button
                 type="button"
                 data-action="manage-billing"
                 ${billingBusy ? 'disabled' : ''}
                 class="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-[#1c1f27] px-3 py-2 text-xs font-medium text-zinc-200 transition hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
               >
                 <i data-lucide="external-link" class="h-3.5 w-3.5"></i>
                 <span>Portal Stripe</span>
               </button>`
            : ''
        }
      </div>
    </div>
  `;
  refreshIcons();
}

export function renderShopHeader({ shop, schedule, role }) {
  const avatarImg = document.getElementById('shop-avatar-img');
  const statusDot = document.getElementById('shop-avatar-status-dot');
  const quickUploadBtn = document.getElementById('btn-avatar-quick-upload');
  const detailsEl = document.getElementById('shop-header-details');
  const kpisEl = document.getElementById('shop-header-kpis');

  const subActive = isSubscriptionActive(shop);
  const effectivelyOpen = Boolean(shop.isOpen && subActive);

  if (avatarImg) {
    avatarImg.src = shop.avatarDataUrl || shop.logoUrl || DEFAULT_AVATAR_SVG_DATA_URL;
    avatarImg.alt = `Ícone da barbearia ${shop.name}`;
  }

  if (statusDot) {
    statusDot.className = `absolute bottom-1 right-1 h-5 w-5 rounded-full border-[3px] border-[#14161b] shadow ${
      effectivelyOpen ? 'bg-emerald-500' : 'bg-rose-500'
    }`;
    statusDot.title = effectivelyOpen ? 'Barbearia aberta' : 'Barbearia fechada ou indisponível';
  }

  if (quickUploadBtn) {
    if (role === ROLES.OWNER) {
      quickUploadBtn.classList.remove('hidden');
      quickUploadBtn.classList.add('flex');
      quickUploadBtn.disabled = !subActive;
    } else {
      quickUploadBtn.classList.add('hidden');
      quickUploadBtn.classList.remove('flex');
    }
  }

  if (detailsEl) {
    const statusBadge = effectivelyOpen
      ? `<span class="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-300">
           <span class="h-1.5 w-1.5 rounded-full bg-emerald-400"></span>
           Aberta
         </span>`
      : `<span class="inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-3 py-1 text-xs font-semibold text-rose-300">
           <span class="h-1.5 w-1.5 rounded-full bg-rose-400"></span>
           ${subActive ? 'Fechada' : 'Indisponível'}
         </span>`;

    const barbersLabel =
      shop.barbersCount === 1 ? '1 barbeiro atendendo' : `${shop.barbersCount} barbeiros atendendo`;

    detailsEl.innerHTML = `
      <div class="flex flex-wrap items-center justify-center gap-2">
        ${statusBadge}
        <span class="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-[#1c1f27] px-3 py-1 text-xs text-zinc-300">
          <i data-lucide="clock" class="h-3.5 w-3.5 text-brand"></i>
          ${escapeHtml(shop.hours)}
        </span>
      </div>

      <h1 class="mt-3 font-display text-2xl font-bold tracking-tight text-white sm:text-3xl">
        ${escapeHtml(shop.name)}
      </h1>

      ${
        shop.slogan
          ? `<p class="mx-auto mt-1.5 max-w-xl text-sm text-zinc-400">${escapeHtml(shop.slogan)}</p>`
          : ''
      }

      <div class="mt-4 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs text-zinc-300">
        ${
          shop.address
            ? `<span class="inline-flex items-center gap-1.5">
                 <i data-lucide="map-pin" class="h-3.5 w-3.5 text-brand"></i>
                 <span>${escapeHtml(shop.address)}</span>
               </span>`
            : ''
        }
        ${
          shop.phone
            ? `<span class="inline-flex items-center gap-1.5">
                 <i data-lucide="phone" class="h-3.5 w-3.5 text-brand"></i>
                 <span>${escapeHtml(shop.phone)}</span>
               </span>`
            : ''
        }
        <span class="inline-flex items-center gap-1.5">
          <i data-lucide="armchair" class="h-3.5 w-3.5 text-brand"></i>
          <span>${escapeHtml(barbersLabel)}</span>
        </span>
      </div>
    `;
  }

  if (kpisEl) {
    const peopleText =
      schedule.waitingCount === 1 ? '1 pessoa' : `${schedule.waitingCount} pessoas`;
    const inChairText =
      schedule.inService.length === 1
        ? '1 na cadeira agora'
        : `${schedule.inService.length} na cadeira agora`;

    const waitMain = effectivelyOpen
      ? formatWaitLabel(schedule.nextClientWaitMin)
      : subActive
      ? 'Fila fechada'
      : 'Fila pausada';
    const waitSub = effectivelyOpen
      ? `Previsão de início às ${formatClock(schedule.nextClientStartAt)}`
      : 'Novas entradas pausadas';

    kpisEl.innerHTML = `
      <div class="flex items-center justify-between rounded-xl border border-white/10 bg-[#1c1f27]/85 px-4 py-3.5">
        <div>
          <p class="text-[11px] font-medium uppercase tracking-wider text-zinc-400">Pessoas na Fila</p>
          <p class="mt-0.5 text-xl font-bold text-white">${escapeHtml(peopleText)}</p>
          <p class="mt-0.5 text-xs text-zinc-400">${escapeHtml(inChairText)}</p>
        </div>
        <div class="flex h-10 w-10 items-center justify-center rounded-xl bg-brand/15 text-brand">
          <i data-lucide="users" class="h-5 w-5"></i>
        </div>
      </div>

      <div class="flex items-center justify-between rounded-xl border border-white/10 bg-[#1c1f27]/85 px-4 py-3.5">
        <div>
          <p class="text-[11px] font-medium uppercase tracking-wider text-zinc-400">Espera p/ Novo Cliente</p>
          <p class="mt-0.5 text-xl font-bold ${effectivelyOpen ? 'text-brand' : 'text-rose-400'}">
            ${escapeHtml(waitMain)}
          </p>
          <p class="mt-0.5 text-xs text-zinc-400">${escapeHtml(waitSub)}</p>
        </div>
        <div class="flex h-10 w-10 items-center justify-center rounded-xl ${
          effectivelyOpen ? 'bg-brand/15 text-brand' : 'bg-rose-500/15 text-rose-400'
        }">
          <i data-lucide="timer" class="h-5 w-5"></i>
        </div>
      </div>
    `;
  }

  refreshIcons();
}

export function renderTabs({ role, activeTab, showProducts, waitingCount }) {
  const nav = document.getElementById('main-tabs');
  if (!nav) return;

  // Order guarantees Produtos is ALWAYS the last tab (RF06)
  const tabs = [
    { id: 'queue', label: 'Fila ao Vivo', icon: 'list-ordered', badge: waitingCount },
    { id: 'services', label: 'Cortes & Preços', icon: 'scissors' },
  ];

  if (role === ROLES.OWNER) {
    tabs.push({ id: 'customize', label: 'Personalizar', icon: 'sliders-horizontal' });
  }

  if (role === ROLES.OWNER || showProducts) {
    tabs.push({
      id: 'products',
      label: 'Produtos',
      icon: 'shopping-bag',
      hiddenForClient: role === ROLES.OWNER && !showProducts,
    });
  }

  nav.innerHTML = tabs
    .map((tab) => {
      const isActive = activeTab === tab.id;
      const baseCls =
        'inline-flex shrink-0 items-center gap-2 rounded-xl px-2.5 py-2 text-xs font-medium transition sm:px-3.5 sm:py-2.5 sm:text-sm';
      const stateCls = isActive
        ? 'bg-brand text-zinc-950 font-semibold shadow'
        : 'text-zinc-300 hover:bg-white/5 hover:text-white';

      const badgeHtml =
        typeof tab.badge === 'number'
          ? `<span class="rounded-full px-1.5 py-0.5 text-[11px] font-bold ${
              isActive ? 'bg-zinc-950/20 text-zinc-950' : 'bg-white/10 text-zinc-200'
            }">${tab.badge}</span>`
          : '';

      const hiddenTag = tab.hiddenForClient
        ? `<span class="rounded-md border border-zinc-600/50 px-1.5 py-0.5 text-[10px] ${
            isActive ? 'border-zinc-950/30 text-zinc-900' : 'text-zinc-400'
          }">Oculta</span>`
        : '';

      return `
        <button
          type="button"
          data-tab="${tab.id}"
          class="${baseCls} ${stateCls}"
          aria-current="${isActive ? 'page' : 'false'}"
        >
          <i data-lucide="${tab.icon}" class="h-4 w-4"></i>
          <span>${escapeHtml(tab.label)}</span>
          ${badgeHtml}
          ${hiddenTag}
        </button>
      `;
    })
    .join('');

  const panels = ['queue', 'services', 'customize', 'products'];
  panels.forEach((panelId) => {
    const el = document.getElementById(`tab-panel-${panelId}`);
    if (!el) return;
    if (panelId === activeTab) {
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  });

  refreshIcons();
}

export function renderOwnerQueueBar({ shop, stats, role }) {
  const bar = document.getElementById('owner-queue-bar');
  if (!bar) return;

  if (role !== ROLES.OWNER) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }

  const subActive = isSubscriptionActive(shop);
  bar.classList.remove('hidden');
  const toggleBtnCls = shop.isOpen
    ? 'bg-rose-500/15 text-rose-200 border-rose-500/35 hover:bg-rose-500/25'
    : 'bg-emerald-500 text-zinc-950 border-emerald-400 hover:bg-emerald-400 font-semibold';

  const completedLabel = stats?.statsError
    ? 'Indisponível agora'
    : `${stats.completedToday} atendimentos`;
  const revenueLabel = stats?.statsError
    ? 'Indisponível agora'
    : formatCurrencyBRL(stats.revenueToday);

  bar.innerHTML = `
    <div class="flex flex-col gap-3 rounded-2xl border border-white/10 bg-[#14161b] p-4 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex flex-wrap items-center gap-4">
        <div class="flex items-center gap-2.5">
          <div class="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-400">
            <i data-lucide="check-check" class="h-4 w-4"></i>
          </div>
          <div>
            <p class="text-[11px] uppercase tracking-wider text-zinc-400">Concluídos hoje</p>
            <p class="text-sm font-bold ${stats?.statsError ? 'text-amber-300' : 'text-white'}">${escapeHtml(completedLabel)}</p>
          </div>
        </div>

        <div class="h-7 w-px bg-white/10 hidden sm:block"></div>

        <div class="flex items-center gap-2.5">
          <div class="flex h-9 w-9 items-center justify-center rounded-xl bg-brand/15 text-brand">
            <i data-lucide="wallet" class="h-4 w-4"></i>
          </div>
          <div>
            <p class="text-[11px] uppercase tracking-wider text-zinc-400">Receita do dia</p>
            <p class="text-sm font-bold ${stats?.statsError ? 'text-amber-300' : 'text-white'}">${escapeHtml(revenueLabel)}</p>
          </div>
        </div>
      </div>

      <button
        id="btn-toggle-queue-open"
        type="button"
        ${!subActive ? 'disabled' : ''}
        class="inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45 ${toggleBtnCls}"
      >
        <i data-lucide="${shop.isOpen ? 'lock' : 'unlock'}" class="h-4 w-4"></i>
        <span>${shop.isOpen ? 'Fechar Fila' : 'Reabrir Fila'}</span>
      </button>
    </div>
  `;

  refreshIcons();
}

export function renderQueueFormState({ shop, services, selectedServiceId, schedule, role }) {
  const modeHint = document.getElementById('queue-mode-hint');
  const closedBanner = document.getElementById('queue-closed-banner');
  const closedTitle = document.getElementById('queue-closed-title');
  const closedDesc = document.getElementById('queue-closed-desc');
  const bannerReopenBtn = document.getElementById('btn-banner-reopen-queue');
  const joinForm = document.getElementById('queue-join-form');
  const serviceSelect = document.getElementById('queue-service-select');
  const submitBtn = document.getElementById('btn-submit-queue');

  const subActive = isSubscriptionActive(shop);
  const canAcceptEntries = Boolean(shop.isOpen && subActive);

  if (modeHint) {
    modeHint.innerHTML =
      role === ROLES.OWNER
        ? '<i data-lucide="user-plus" class="h-3.5 w-3.5 text-brand"></i><span>Cadastro rápido (Dono)</span>'
        : '<i data-lucide="sparkles" class="h-3.5 w-3.5 text-brand"></i><span>Auto-atendimento público</span>';
  }

  if (canAcceptEntries) {
    closedBanner?.classList.add('hidden');
    joinForm?.classList.remove('hidden');
  } else {
    closedBanner?.classList.remove('hidden');
    joinForm?.classList.add('hidden');

    if (closedTitle && closedDesc) {
      if (!subActive) {
        closedTitle.textContent = 'Fila online temporariamente indisponível';
        closedDesc.textContent =
          role === ROLES.OWNER
            ? 'Ative sua assinatura na seção acima ou na aba Personalizar para liberar a entrada de clientes na fila.'
            : 'Esta barbearia está com o atendimento online temporariamente indisponível no momento.';
      } else {
        closedTitle.textContent = 'Fila fechada no momento';
        closedDesc.textContent =
          'Não é possível adicionar novos nomes agora. Quem já está na fila ou na cadeira segue sendo atendido normalmente.';
      }
    }

    if (bannerReopenBtn) {
      if (role === ROLES.OWNER && subActive) {
        bannerReopenBtn.classList.remove('hidden');
        bannerReopenBtn.classList.add('inline-flex');
      } else {
        bannerReopenBtn.classList.add('hidden');
        bannerReopenBtn.classList.remove('inline-flex');
      }
    }
  }

  if (serviceSelect) {
    const validSelected = services.some((s) => s.id === selectedServiceId)
      ? selectedServiceId
      : services[0]?.id || '';

    const currentSignature = services.map((s) => `${s.id}:${s.name}:${s.price}:${s.durationMin}`).join('|');
    if (serviceSelect.dataset.signature !== currentSignature) {
      serviceSelect.dataset.signature = currentSignature;
      if (services.length === 0) {
        serviceSelect.innerHTML = '<option value="">Nenhum corte cadastrado</option>';
      } else {
        serviceSelect.innerHTML = services
          .map(
            (s) =>
              `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} — ${escapeHtml(
                formatCurrencyBRL(s.price)
              )} (${s.durationMin} min)</option>`
          )
          .join('');
      }
    }

    if (validSelected && serviceSelect.value !== validSelected) {
      serviceSelect.value = validSelected;
    }

    if (submitBtn) {
      submitBtn.disabled = services.length === 0 || !canAcceptEntries;
    }

    const chosenService = services.find((s) => s.id === serviceSelect.value) || services[0] || null;
    renderQueuePreview({ schedule, service: chosenService });
  }

  refreshIcons();
}

export function renderQueuePreview({ schedule, service }) {
  const box = document.getElementById('queue-preview-box');
  if (!box) return;

  if (!service) {
    box.innerHTML = `
      <p class="text-xs text-zinc-400">
        Cadastre pelo menos um corte na aba <strong>Cortes &amp; Preços</strong> para liberar entradas na fila.
      </p>
    `;
    return;
  }

  const preview = previewNewEntry(schedule, service);

  box.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2.5">
      <span class="inline-flex items-center gap-1.5 text-xs font-semibold text-brand">
        <i data-lucide="calendar-clock" class="h-3.5 w-3.5"></i>
        Prévia automática da sua vez
      </span>
      <span class="text-xs font-semibold text-white">
        ${escapeHtml(service.name)} · ${escapeHtml(formatCurrencyBRL(service.price))}
      </span>
    </div>
    <div class="mt-3 grid grid-cols-1 gap-2 text-center sm:grid-cols-3 sm:gap-4">
      <div class="rounded-lg bg-[#14161b]/80 px-2 py-2">
        <p class="text-[10px] uppercase tracking-wider text-zinc-400">Espera estimada</p>
        <p class="mt-0.5 text-xs font-bold text-white sm:text-sm">${escapeHtml(
          formatWaitLabel(preview.estimatedWaitMin)
        )}</p>
      </div>
      <div class="rounded-lg bg-[#14161b]/80 px-2 py-2">
        <p class="text-[10px] uppercase tracking-wider text-zinc-400">Início previsto</p>
        <p class="mt-0.5 text-xs font-bold text-brand sm:text-sm">${escapeHtml(
          formatClock(preview.estimatedStartAt)
        )}</p>
      </div>
      <div class="rounded-lg bg-[#14161b]/80 px-2 py-2">
        <p class="text-[10px] uppercase tracking-wider text-zinc-400">Duração</p>
        <p class="mt-0.5 text-xs font-bold text-white sm:text-sm">${preview.durationMin} min</p>
      </div>
    </div>
  `;

  refreshIcons();
}

export function renderQueueLists({ schedule, role, clientTickets = [], subscriptionActive = true }) {
  const container = document.getElementById('queue-lists-container');
  if (!container) return;

  const isOwner = role === ROLES.OWNER;
  const ticketSet = new Set(clientTickets);

  const inServiceHtml =
    schedule.inService.length === 0
      ? `<div class="rounded-xl border border-dashed border-white/10 bg-[#14161b]/60 p-6 text-center text-xs text-zinc-400">
           Nenhuma cadeira em atendimento no momento.
         </div>`
      : `<div class="grid grid-cols-1 gap-3 md:grid-cols-2">
           ${schedule.inService
             .map((item) => {
               const isMine = ticketSet.has(item.id);
               const remLabel =
                 item.remainingMin === 0
                   ? 'Finalizando agora'
                   : `${item.remainingMin} min restantes`;

               return `
                 <article class="flex flex-col justify-between rounded-xl border border-emerald-500/25 bg-[#14161b] p-4 shadow-md">
                   <div>
                     <div class="flex items-start justify-between gap-2">
                       <div class="flex flex-wrap items-center gap-2">
                         <span class="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                           <span class="h-1.5 w-1.5 rounded-full bg-emerald-400"></span>
                           Na Cadeira
                         </span>
                         ${
                           isMine
                             ? '<span class="rounded-full bg-brand px-2 py-0.5 text-[11px] font-bold text-zinc-950">Você</span>'
                             : ''
                         }
                       </div>
                       <span class="text-xs font-semibold text-zinc-200">${escapeHtml(
                         formatCurrencyBRL(item.price)
                       )}</span>
                     </div>

                     <h3 class="mt-2.5 text-base font-semibold text-white">${escapeHtml(
                       item.customerName
                     )}</h3>
                     <p class="text-xs text-zinc-300">${escapeHtml(item.serviceName)} · ${
                 item.durationMin
               } min</p>
                     ${
                       item.notes
                         ? `<p class="mt-1.5 rounded-lg bg-[#1c1f27] px-2.5 py-1.5 text-xs text-zinc-400">"${escapeHtml(
                             item.notes
                           )}"</p>`
                         : ''
                     }
                   </div>

                   <div class="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
                     <div class="text-xs">
                       <span class="font-semibold text-emerald-300">${escapeHtml(remLabel)}</span>
                       <span class="text-zinc-500"> · </span>
                       <span class="text-zinc-400">Término ~${escapeHtml(
                         formatClock(item.estimatedEndAt)
                       )}</span>
                     </div>

                     ${
                       isOwner
                         ? `<div class="flex items-center gap-2">
                              <button
                                type="button"
                                data-action="complete-queue"
                                data-id="${escapeHtml(item.id)}"
                                ${!subscriptionActive ? 'disabled' : ''}
                                class="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                <i data-lucide="check" class="h-3.5 w-3.5"></i>
                                <span>Concluir</span>
                              </button>
                              <button
                                type="button"
                                data-action="remove-queue"
                                data-id="${escapeHtml(item.id)}"
                                title="Remover da cadeira"
                                ${!subscriptionActive ? 'disabled' : ''}
                                class="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#1c1f27] px-2.5 py-1.5 text-xs text-zinc-300 transition hover:border-rose-500/40 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                <i data-lucide="trash-2" class="h-3.5 w-3.5"></i>
                              </button>
                            </div>`
                         : ''
                     }
                   </div>
                 </article>
               `;
             })
             .join('')}
         </div>`;

  const waitingHtml =
    schedule.waiting.length === 0
      ? `<div class="rounded-xl border border-dashed border-white/10 bg-[#14161b]/60 p-6 text-center text-xs text-zinc-400">
           Ninguém aguardando na fila no momento.
         </div>`
      : `<div class="space-y-3">
           ${schedule.waiting
             .map((item) => {
               const isMine = ticketSet.has(item.id);
               return `
                 <article class="flex flex-col justify-between gap-3 rounded-xl border ${
                   isMine ? 'border-brand/50 bg-brand/[0.04]' : 'border-white/10 bg-[#14161b]'
                 } p-4 sm:flex-row sm:items-center">
                   <div class="flex items-start gap-3.5">
                     <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#1c1f27] text-sm font-bold text-brand ring-1 ring-white/10">
                       #${item.position}
                     </div>
                     <div class="min-w-0">
                       <div class="flex flex-wrap items-center gap-2">
                         <h3 class="text-sm font-semibold text-white sm:text-base">${escapeHtml(
                           item.customerName
                         )}</h3>
                         ${
                           isMine
                             ? '<span class="rounded-full bg-brand px-2 py-0.5 text-[11px] font-bold text-zinc-950">Você</span>'
                             : ''
                         }
                       </div>
                       <p class="mt-0.5 text-xs text-zinc-300">
                         ${escapeHtml(item.serviceName)} ·
                         <span class="font-medium text-white">${escapeHtml(
                           formatCurrencyBRL(item.price)
                         )}</span>
                         · ${item.durationMin} min
                       </p>
                       ${
                         item.notes
                           ? `<p class="mt-1 text-xs text-zinc-400">"${escapeHtml(item.notes)}"</p>`
                           : ''
                       }
                     </div>
                   </div>

                   <div class="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3 sm:border-t-0 sm:pt-0">
                     <div class="text-left sm:text-right">
                       <p class="text-xs font-semibold text-brand">${escapeHtml(
                         formatWaitLabel(item.estimatedWaitMin)
                       )}</p>
                       <p class="text-[11px] text-zinc-400">Previsto às ${escapeHtml(
                         formatClock(item.estimatedStartAt)
                       )}</p>
                     </div>

                     ${
                       isOwner
                         ? `<div class="flex items-center gap-2">
                              <button
                                type="button"
                                data-action="call-queue"
                                data-id="${escapeHtml(item.id)}"
                                ${!subscriptionActive ? 'disabled' : ''}
                                class="inline-flex items-center gap-1 rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                <i data-lucide="play" class="h-3.5 w-3.5"></i>
                                <span>Chamar</span>
                              </button>
                              <button
                                type="button"
                                data-action="remove-queue"
                                data-id="${escapeHtml(item.id)}"
                                title="Remover da fila"
                                ${!subscriptionActive ? 'disabled' : ''}
                                class="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#1c1f27] px-2.5 py-1.5 text-xs text-zinc-300 transition hover:border-rose-500/40 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                <i data-lucide="trash-2" class="h-3.5 w-3.5"></i>
                              </button>
                            </div>`
                         : ''
                     }
                   </div>
                 </article>
               `;
             })
             .join('')}
         </div>`;

  container.innerHTML = `
    <div class="space-y-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="flex items-center gap-2 text-base font-semibold text-white">
          <i data-lucide="armchair" class="h-4 w-4 shrink-0 text-emerald-400"></i>
          <span>Na Cadeira (Em Atendimento)</span>
        </h2>
        <span class="shrink-0 whitespace-nowrap rounded-full bg-white/5 px-2.5 py-0.5 text-xs font-medium text-zinc-300">
          ${schedule.inService.length} de ${schedule.barbersCount} ${
    schedule.barbersCount === 1 ? 'cadeira' : 'cadeiras'
  }
        </span>
      </div>
      ${inServiceHtml}
    </div>

    <div class="space-y-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="flex items-center gap-2 text-base font-semibold text-white">
          <i data-lucide="list-ordered" class="h-4 w-4 shrink-0 text-brand"></i>
          <span>Fila de Espera (Ordem de Chegada)</span>
        </h2>
        <span class="shrink-0 whitespace-nowrap rounded-full bg-white/5 px-2.5 py-0.5 text-xs font-medium text-zinc-300">
          ${schedule.waiting.length} aguardando
        </span>
      </div>
      ${waitingHtml}
    </div>
  `;

  refreshIcons();
}

export function renderServicesTab({
  services,
  selectedCategory,
  role,
  isOpen,
  subscriptionActive = true,
}) {
  const panel = document.getElementById('tab-panel-services');
  if (!panel) return;

  const isOwner = role === ROLES.OWNER;
  const canJoin = Boolean(isOpen && subscriptionActive);
  const categories = ['Todos', ...SERVICE_CATEGORIES];
  const filtered =
    selectedCategory === 'Todos'
      ? services
      : services.filter((s) => s.category === selectedCategory);

  panel.innerHTML = `
    <div class="flex flex-col gap-4 rounded-2xl border border-white/10 bg-[#14161b] p-5 sm:p-6">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-lg font-semibold text-white">Cortes &amp; Preços</h2>
          <p class="text-xs text-zinc-400">Escolha o serviço para entrar diretamente na fila com duração estimada.</p>
        </div>

        ${
          isOwner
            ? `<button
                 type="button"
                 data-action="new-service"
                 ${!subscriptionActive ? 'disabled' : ''}
                 class="inline-flex items-center gap-1.5 rounded-xl bg-brand px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
               >
                 <i data-lucide="plus" class="h-4 w-4"></i>
                 <span>Novo Corte</span>
               </button>`
            : ''
        }
      </div>

      <!-- Category Filter -->
      <div class="flex flex-wrap gap-2">
        ${categories
          .map((cat) => {
            const active = selectedCategory === cat;
            return `
              <button
                type="button"
                data-service-category="${escapeHtml(cat)}"
                class="rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                  active
                    ? 'bg-brand text-zinc-950 font-semibold'
                    : 'border border-white/10 bg-[#1c1f27] text-zinc-300 hover:border-brand/40 hover:text-white'
                }"
              >
                ${escapeHtml(cat)}
              </button>
            `;
          })
          .join('')}
      </div>

      <!-- Services Grid -->
      ${
        filtered.length === 0
          ? `<div class="rounded-xl border border-dashed border-white/10 p-8 text-center text-xs text-zinc-400">
               Nenhum corte cadastrado nesta categoria.
             </div>`
          : `<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
               ${filtered
                 .map(
                   (service) => `
                     <article class="flex flex-col justify-between rounded-xl border border-white/10 bg-[#1c1f27]/75 p-4 transition hover:border-white/20">
                       <div>
                         <div class="flex items-start justify-between gap-2">
                           <span class="rounded-md bg-brand/15 px-2 py-0.5 text-[11px] font-semibold text-brand">
                             ${escapeHtml(service.category)}
                           </span>
                           <span class="text-base font-bold text-white">${escapeHtml(
                             formatCurrencyBRL(service.price)
                           )}</span>
                         </div>

                         <h3 class="mt-2.5 text-base font-semibold text-white">${escapeHtml(
                           service.name
                         )}</h3>
                         ${
                           service.description
                             ? `<p class="mt-1 text-xs leading-relaxed text-zinc-400">${escapeHtml(
                                 service.description
                               )}</p>`
                             : ''
                         }
                       </div>

                       <div class="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
                         <span class="inline-flex items-center gap-1.5 text-xs text-zinc-300">
                           <i data-lucide="clock" class="h-3.5 w-3.5 text-brand"></i>
                           <span>${service.durationMin} min</span>
                         </span>

                         <div class="flex items-center gap-2">
                           ${
                             isOwner
                               ? `<button
                                    type="button"
                                    data-action="edit-service"
                                    data-id="${escapeHtml(service.id)}"
                                    title="Editar corte"
                                    ${!subscriptionActive ? 'disabled' : ''}
                                    class="inline-flex items-center justify-center rounded-lg border border-white/10 bg-[#14161b] p-1.5 text-zinc-300 transition hover:border-brand/50 hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
                                  >
                                    <i data-lucide="pencil" class="h-3.5 w-3.5"></i>
                                  </button>
                                  <button
                                    type="button"
                                    data-action="delete-service"
                                    data-id="${escapeHtml(service.id)}"
                                    title="Excluir corte"
                                    ${!subscriptionActive ? 'disabled' : ''}
                                    class="inline-flex items-center justify-center rounded-lg border border-white/10 bg-[#14161b] p-1.5 text-zinc-300 transition hover:border-rose-500/50 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-45"
                                  >
                                    <i data-lucide="trash-2" class="h-3.5 w-3.5"></i>
                                  </button>`
                               : ''
                           }

                           <button
                             type="button"
                             data-action="quick-join-service"
                             data-id="${escapeHtml(service.id)}"
                             ${!canJoin ? 'disabled' : ''}
                             class="inline-flex items-center gap-1.5 rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                           >
                             <i data-lucide="arrow-right-circle" class="h-3.5 w-3.5"></i>
                             <span>${canJoin ? 'Entrar na Fila' : 'Indisponível'}</span>
                           </button>
                         </div>
                       </div>
                     </article>
                   `
                 )
                 .join('')}
             </div>`
      }
    </div>
  `;

  refreshIcons();
}

export function renderCustomizeTab({
  shop,
  role,
  billingBusy = false,
  preserveDirtyForm = false,
}) {
  const panel = document.getElementById('tab-panel-customize');
  if (!panel) return;

  if (role !== ROLES.OWNER) {
    panel.innerHTML = '';
    return;
  }

  const sub = getSubscriptionDisplay(shop);
  const subBadgeMap = {
    emerald: 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300',
    amber: 'border-amber-500/30 bg-amber-500/15 text-amber-300',
    rose: 'border-rose-500/30 bg-rose-500/15 text-rose-300',
  };

  const swatchClassMap = {
    amber: 'swatch-amber',
    copper: 'swatch-copper',
    emerald: 'swatch-emerald',
    crimson: 'swatch-crimson',
    steel: 'swatch-steel',
    champagne: 'swatch-champagne',
  };

  const swatchesHtml = Object.values(ACCENT_PALETTE)
    .map((color) => {
      const active = shop.accentColor === color.id;
      const swatchCls = swatchClassMap[color.id] || 'swatch-amber';
      return `
        <button
          type="button"
          data-accent-color="${color.id}"
          ${!sub.active ? 'disabled' : ''}
          class="flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
            active
              ? 'border-white bg-white/10 text-white shadow'
              : 'border-white/10 bg-[#1c1f27] text-zinc-300 hover:border-white/30'
          }"
        >
          <span class="h-4 w-4 rounded-full ring-2 ring-white/20 ${swatchCls}"></span>
          <span>${escapeHtml(color.name)}</span>
        </button>
      `;
    })
    .join('');

  // V-05: When subscription is already active, hide new Checkout buttons to prevent double billing
  const billingActionsHtml = sub.active
    ? `<button
         type="button"
         data-action="manage-billing"
         ${billingBusy ? 'disabled' : ''}
         class="inline-flex items-center gap-1.5 rounded-xl bg-brand px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
       >
         <i data-lucide="external-link" class="h-3.5 w-3.5"></i>
         <span>Gerenciar / Trocar Plano (Stripe Portal)</span>
       </button>`
    : `<button
         type="button"
         data-action="subscribe-monthly"
         ${billingBusy ? 'disabled' : ''}
         class="inline-flex items-center gap-1.5 rounded-xl bg-brand px-4 py-2.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
       >
         <i data-lucide="credit-card" class="h-3.5 w-3.5"></i>
         <span>Assinar Mensal — R$ 25,00/mês</span>
       </button>

       <button
         type="button"
         data-action="subscribe-yearly"
         ${billingBusy ? 'disabled' : ''}
         class="inline-flex items-center gap-1.5 rounded-xl border border-brand/40 bg-brand/10 px-4 py-2.5 text-xs font-semibold text-brand transition hover:bg-brand/20 disabled:cursor-not-allowed disabled:opacity-50"
       >
         <i data-lucide="sparkles" class="h-3.5 w-3.5"></i>
         <span>Assinar Anual — R$ 200,00/ano</span>
       </button>

       ${
         sub.hasStripeCustomer
           ? `<button
                type="button"
                data-action="manage-billing"
                ${billingBusy ? 'disabled' : ''}
                class="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#1c1f27] px-4 py-2.5 text-xs font-medium text-zinc-200 transition hover:border-white/25 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                <i data-lucide="external-link" class="h-3.5 w-3.5"></i>
                <span>Regularizar no Stripe Portal</span>
              </button>`
           : ''
       }`;

  const billingCardInnerHtml = `
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="flex items-center gap-2 text-lg font-semibold text-white">
          <i data-lucide="credit-card" class="h-5 w-5 text-brand"></i>
          <span>Assinatura &amp; Plano</span>
        </h2>
        <p class="mt-0.5 text-xs text-zinc-400">
          ${
            sub.active
              ? 'Assinatura ativa. Alterações entre plano Mensal/Anual, cartão e cancelamento são feitas com segurança no Stripe Portal.'
              : 'Ative seu plano recorrente via Stripe: Mensal por R$ 25,00/mês ou Anual por R$ 200,00/ano (economia de R$ 100/ano).'
          }
        </p>
      </div>

      <span class="rounded-full border px-3 py-1 text-xs font-semibold ${
        subBadgeMap[sub.badgeTone] || subBadgeMap.rose
      }">
        ${escapeHtml(sub.statusLabel)}
      </span>
    </div>

    <div class="grid grid-cols-1 gap-3 rounded-xl border border-white/10 bg-[#1c1f27]/75 p-4 sm:grid-cols-2">
      <div>
        <p class="text-[11px] uppercase tracking-wider text-zinc-400">Plano Atual</p>
        <p class="mt-0.5 text-sm font-semibold text-white">${escapeHtml(sub.planLabel)}</p>
      </div>
      <div>
        <p class="text-[11px] uppercase tracking-wider text-zinc-400">Próxima Renovação / Vigência</p>
        <p class="mt-0.5 text-sm font-semibold text-white">
          ${escapeHtml(sub.periodEndFormatted || 'Aguardando ativação')}
        </p>
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-2.5">
      ${billingActionsHtml}
    </div>
  `;

  // B-02: Preserve unsaved user edits in #customize-shop-form during background Realtime refreshes
  if (preserveDirtyForm && panel.querySelector('#customize-shop-form')) {
    const billingCardEl = panel.querySelector('#customize-billing-card');
    if (billingCardEl) {
      billingCardEl.innerHTML = billingCardInnerHtml;
    }
    const avatarPreviewEl = panel.querySelector('#customize-avatar-preview');
    if (avatarPreviewEl) {
      avatarPreviewEl.src = shop.avatarDataUrl || shop.logoUrl || DEFAULT_AVATAR_SVG_DATA_URL;
    }
    const swatchesListEl = panel.querySelector('#customize-swatches-list');
    if (swatchesListEl) {
      swatchesListEl.innerHTML = swatchesHtml;
    }
    refreshIcons();
    return;
  }

  panel.innerHTML = `
    <!-- RF13: Stripe Subscription & Plan Management Card -->
    <div id="customize-billing-card" class="space-y-4 rounded-2xl border border-white/10 bg-[#14161b] p-5 sm:p-6">
      ${billingCardInnerHtml}
    </div>

    <div class="space-y-6 rounded-2xl border border-white/10 bg-[#14161b] p-5 sm:p-6">
      <div>
        <h2 class="text-lg font-semibold text-white">Personalizar Barbearia</h2>
        <p class="text-xs text-zinc-400">
          Ajuste a identidade visual, dados de contato, cadeiras ativas e exibição da aba de produtos.
        </p>
      </div>

      <!-- Circular Avatar Upload Section (RF07 / RF12 Supabase Storage) -->
      <div class="flex flex-col items-center gap-4 rounded-xl border border-white/10 bg-[#1c1f27]/70 p-4 sm:flex-row">
        <img
          id="customize-avatar-preview"
          src="${escapeHtml(shop.avatarDataUrl || shop.logoUrl || DEFAULT_AVATAR_SVG_DATA_URL)}"
          alt="Prévia do ícone circular"
          class="h-20 w-20 shrink-0 rounded-full bg-[#14161b] object-cover ring-4 ring-brand ring-offset-4 ring-offset-[#1c1f27]"
        />
        <div class="flex-1 text-center sm:text-left">
          <p class="text-sm font-semibold text-white">Ícone Circular da Barbearia (Supabase Storage)</p>
          <p class="mt-0.5 text-xs text-zinc-400">
            Recorte centralizado 1:1 e redimensionamento 256×256 antes do envio para o bucket público <code>shop-logos</code>.
          </p>
          <div class="mt-3 flex flex-wrap justify-center gap-2 sm:justify-start">
            <button
              id="btn-customize-upload-avatar"
              type="button"
              ${!sub.active ? 'disabled' : ''}
              class="inline-flex items-center gap-1.5 rounded-xl bg-brand px-3.5 py-2 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <i data-lucide="upload" class="h-3.5 w-3.5"></i>
              <span>Enviar Foto</span>
            </button>
            <button
              id="btn-customize-reset-avatar"
              type="button"
              ${(!shop.avatarDataUrl && !shop.logoUrl) || !sub.active ? 'disabled' : ''}
              class="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#14161b] px-3.5 py-2 text-xs font-medium text-zinc-200 transition hover:border-white/25 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <i data-lucide="rotate-ccw" class="h-3.5 w-3.5"></i>
              <span>Restaurar Padrão</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Accent Color Palette (RF07) -->
      <div>
        <label class="mb-2 block text-xs font-medium text-zinc-300">Cor de Destaque da Marca</label>
        <div id="customize-swatches-list" class="flex flex-wrap gap-2">${swatchesHtml}</div>
      </div>

      <!-- Shop Info & Operational Settings Form -->
      <form id="customize-shop-form" class="space-y-4 border-t border-white/10 pt-5">
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label for="shop-input-name" class="mb-1.5 block text-xs font-medium text-zinc-300">
              Nome da barbearia <span class="text-rose-400">*</span>
            </label>
            <input
              id="shop-input-name"
              name="name"
              type="text"
              required
              maxlength="80"
              ${!sub.active ? 'disabled' : ''}
              value="${escapeHtml(shop.name)}"
              class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none disabled:opacity-50"
            />
          </div>

          <div>
            <label for="shop-input-hours" class="mb-1.5 block text-xs font-medium text-zinc-300">
              Horário de funcionamento
            </label>
            <input
              id="shop-input-hours"
              name="hours"
              type="text"
              maxlength="80"
              ${!sub.active ? 'disabled' : ''}
              value="${escapeHtml(shop.hours)}"
              class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none disabled:opacity-50"
            />
          </div>
        </div>

        <div>
          <label for="shop-input-slogan" class="mb-1.5 block text-xs font-medium text-zinc-300">
            Slogan
          </label>
          <input
            id="shop-input-slogan"
            name="slogan"
            type="text"
            maxlength="140"
            ${!sub.active ? 'disabled' : ''}
            value="${escapeHtml(shop.slogan)}"
            class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none disabled:opacity-50"
          />
        </div>

        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label for="shop-input-address" class="mb-1.5 block text-xs font-medium text-zinc-300">
              Endereço
            </label>
            <input
              id="shop-input-address"
              name="address"
              type="text"
              maxlength="160"
              ${!sub.active ? 'disabled' : ''}
              value="${escapeHtml(shop.address)}"
              class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none disabled:opacity-50"
            />
          </div>

          <div>
            <label for="shop-input-phone" class="mb-1.5 block text-xs font-medium text-zinc-300">
              Telefone / WhatsApp
            </label>
            <input
              id="shop-input-phone"
              name="phone"
              type="text"
              maxlength="40"
              ${!sub.active ? 'disabled' : ''}
              value="${escapeHtml(shop.phone)}"
              class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none disabled:opacity-50"
            />
          </div>
        </div>

        <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div>
            <label for="shop-input-barbers" class="mb-1.5 block text-xs font-medium text-zinc-300">
              Barbeiros / Cadeiras ativas
            </label>
            <input
              id="shop-input-barbers"
              name="barbersCount"
              type="number"
              min="1"
              max="20"
              required
              ${!sub.active ? 'disabled' : ''}
              value="${shop.barbersCount}"
              class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none disabled:opacity-50"
            />
          </div>

          <div>
            <label for="shop-input-status" class="mb-1.5 block text-xs font-medium text-zinc-300">
              Status da barbearia
            </label>
            <select
              id="shop-input-status"
              name="isOpen"
              ${!sub.active ? 'disabled' : ''}
              class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none disabled:opacity-50"
            >
              <option value="true" ${shop.isOpen ? 'selected' : ''}>Aberta (aceitando fila)</option>
              <option value="false" ${!shop.isOpen ? 'selected' : ''}>Fechada (fila pausada)</option>
            </select>
          </div>

          <div class="flex items-end">
            <label class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-xs font-medium text-zinc-200">
              <span>Exibir aba Produtos</span>
              <input
                id="shop-input-show-products"
                name="showProducts"
                type="checkbox"
                ${!sub.active ? 'disabled' : ''}
                ${shop.showProducts ? 'checked' : ''}
                class="h-4 w-4 accent-[var(--brand-accent)]"
              />
            </label>
          </div>
        </div>

        <div class="flex justify-end pt-2">
          <button
            id="btn-save-customize"
            type="submit"
            ${!sub.active ? 'disabled' : ''}
            class="inline-flex items-center gap-2 rounded-xl bg-brand px-5 py-2.5 text-sm font-semibold text-zinc-950 shadow-lg shadow-brand/20 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <i data-lucide="save" class="h-4 w-4"></i>
            <span>Salvar Alterações</span>
          </button>
        </div>
      </form>
    </div>
  `;

  refreshIcons();
}

export function renderProductsTab({ products, shop, role }) {
  const panel = document.getElementById('tab-panel-products');
  if (!panel) return;

  const isOwner = role === ROLES.OWNER;
  if (!isOwner && !shop.showProducts) {
    panel.innerHTML = '';
    return;
  }

  const subActive = isSubscriptionActive(shop);
  const badgeStyle = {
    in_stock: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    low_stock: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    out_of_stock: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  };

  panel.innerHTML = `
    <div class="flex flex-col gap-5 rounded-2xl border border-white/10 bg-[#14161b] p-5 sm:p-6">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-lg font-semibold text-white">Produtos da Barbearia</h2>
          <p class="text-xs text-zinc-400">Vitrine opcional de cuidados para cabelo, barba e acessórios.</p>
        </div>

        ${
          isOwner
            ? `<div class="flex flex-wrap items-center gap-2.5">
                 <button
                   id="btn-toggle-products-visibility"
                   type="button"
                   ${!subActive ? 'disabled' : ''}
                   class="inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                     shop.showProducts
                       ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20'
                       : 'border-zinc-600/40 bg-[#1c1f27] text-zinc-300 hover:border-white/30'
                   }"
                 >
                   <i data-lucide="${shop.showProducts ? 'eye' : 'eye-off'}" class="h-3.5 w-3.5"></i>
                   <span>${shop.showProducts ? 'Visível para Clientes' : 'Oculta para Clientes'}</span>
                 </button>

                 <button
                   type="button"
                   data-action="new-product"
                   ${!subActive ? 'disabled' : ''}
                   class="inline-flex items-center gap-1.5 rounded-xl bg-brand px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                 >
                   <i data-lucide="plus" class="h-4 w-4"></i>
                   <span>Novo Produto</span>
                 </button>
               </div>`
            : ''
        }
      </div>

      ${
        isOwner && !shop.showProducts
          ? `<div class="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
               A aba <strong>Produtos</strong> está oculta na Página Pública do Cliente. Ative o botão acima quando quiser exibi-la.
             </div>`
          : ''
      }

      ${
        products.length === 0
          ? `<div class="rounded-xl border border-dashed border-white/10 p-8 text-center text-xs text-zinc-400">
               Nenhum produto cadastrado no momento.
             </div>`
          : `<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
               ${products
                 .map((product) => {
                   const avail = PRODUCT_AVAILABILITY[product.availability] || PRODUCT_AVAILABILITY.in_stock;
                   return `
                     <article class="flex flex-col justify-between rounded-xl border border-white/10 bg-[#1c1f27]/75 p-4 transition hover:border-white/20">
                       <div>
                         <div class="flex items-start justify-between gap-2">
                           <span class="rounded-md bg-brand/15 px-2 py-0.5 text-[11px] font-semibold text-brand">
                             ${escapeHtml(product.category)}
                           </span>
                           <span class="rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                             badgeStyle[avail.value]
                           }">
                             ${escapeHtml(avail.label)}
                           </span>
                         </div>

                         <h3 class="mt-2.5 text-base font-semibold text-white">${escapeHtml(
                           product.name
                         )}</h3>
                         ${
                           product.description
                             ? `<p class="mt-1 text-xs leading-relaxed text-zinc-400">${escapeHtml(
                                 product.description
                               )}</p>`
                             : ''
                         }
                       </div>

                       <div class="mt-4 flex items-center justify-between border-t border-white/10 pt-3">
                         <span class="text-base font-bold text-white">${escapeHtml(
                           formatCurrencyBRL(product.price)
                         )}</span>

                         ${
                           isOwner
                             ? `<div class="flex items-center gap-2">
                                  <button
                                    type="button"
                                    data-action="edit-product"
                                    data-id="${escapeHtml(product.id)}"
                                    title="Editar produto"
                                    ${!subActive ? 'disabled' : ''}
                                    class="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#14161b] px-2.5 py-1.5 text-xs text-zinc-300 transition hover:border-brand/50 hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
                                  >
                                    <i data-lucide="pencil" class="h-3.5 w-3.5"></i>
                                    <span>Editar</span>
                                  </button>
                                  <button
                                    type="button"
                                    data-action="delete-product"
                                    data-id="${escapeHtml(product.id)}"
                                    title="Excluir produto"
                                    ${!subActive ? 'disabled' : ''}
                                    class="inline-flex items-center justify-center rounded-lg border border-white/10 bg-[#14161b] p-1.5 text-zinc-300 transition hover:border-rose-500/50 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-45"
                                  >
                                    <i data-lucide="trash-2" class="h-3.5 w-3.5"></i>
                                  </button>
                                </div>`
                             : ''
                         }
                       </div>
                     </article>
                   `;
                 })
                 .join('')}
             </div>`
      }
    </div>
  `;

  refreshIcons();
}

export function closeModal() {
  const backdrop = document.getElementById('modal-backdrop');
  const dialog = document.getElementById('modal-dialog');
  if (!backdrop || !dialog) return;
  backdrop.classList.add('hidden');
  backdrop.classList.remove('flex');
  dialog.innerHTML = '';
}

function showModalHtml(html) {
  const backdrop = document.getElementById('modal-backdrop');
  const dialog = document.getElementById('modal-dialog');
  if (!backdrop || !dialog) return;
  dialog.innerHTML = html;
  backdrop.classList.remove('hidden');
  backdrop.classList.add('flex');
  refreshIcons();
}

export function openAuthModal({ mode = 'login', isSandbox = false } = {}) {
  const isSignup = mode === 'signup';
  const isRecover = mode === 'recover';
  const modalTitle = isRecover
    ? 'Recuperar Senha'
    : isSignup
    ? 'Cadastrar Minha Barbearia'
    : 'Acesso do Proprietário';

  showModalHtml(`
    <div class="flex items-center justify-between border-b border-white/10 px-5 py-4">
      <h3 id="modal-title" class="flex items-center gap-2 text-base font-semibold text-white">
        <i data-lucide="shield-check" class="h-4 w-4 text-brand"></i>
        <span>${modalTitle}</span>
      </h3>
      <button type="button" data-modal-close class="rounded-lg p-1 text-zinc-400 hover:bg-white/5 hover:text-white">
        <i data-lucide="x" class="h-4 w-4"></i>
      </button>
    </div>

    <div class="p-5 space-y-4">
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 rounded-xl border border-white/10 bg-[#1c1f27] p-1">
        <button
          type="button"
          data-auth-switch="login"
          class="rounded-lg py-2 text-xs font-semibold transition ${
            !isSignup ? 'bg-brand text-zinc-950' : 'text-zinc-300 hover:text-white'
          }"
        >
          Entrar na Conta
        </button>
        <button
          type="button"
          data-auth-switch="signup"
          class="rounded-lg py-2 text-xs font-semibold transition ${
            isSignup ? 'bg-brand text-zinc-950' : 'text-zinc-300 hover:text-white'
          }"
        >
          Criar Barbearia
        </button>
      </div>

      ${
        isSandbox && !isSignup && !isRecover
          ? `<div class="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
               Conta demo do Sandbox: <strong>dono@barberqueue.demo</strong> / senha: <strong>demo-password-123</strong> (ou crie uma nova conta ao lado).
             </div>`
          : ''
      }

      ${
        isRecover
          ? `<p class="text-xs leading-relaxed text-zinc-300">
               Informe o e-mail cadastrado da sua barbearia. Enviaremos um link seguro para você definir uma nova senha.
             </p>`
          : ''
      }

      <form id="modal-auth-form" class="space-y-4">
        <input type="hidden" name="authMode" value="${isRecover ? 'recover' : isSignup ? 'signup' : 'login'}" />

        ${
          isSignup
            ? `<div>
                 <label class="mb-1.5 block text-xs font-medium text-zinc-300">Nome da Barbearia *</label>
                 <input
                   name="shopName"
                   type="text"
                   required
                   maxlength="80"
                   placeholder="Ex: Barbearia Império"
                   class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-brand focus:outline-none"
                 />
               </div>`
            : ''
        }

        <div>
          <label class="mb-1.5 block text-xs font-medium text-zinc-300">E-mail *</label>
          <input
            name="email"
            type="email"
            required
            maxlength="120"
            placeholder="barbeiro@exemplo.com"
            class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-brand focus:outline-none"
          />
        </div>

        ${
          isRecover
            ? ''
            : `<div>
                 <div class="mb-1.5 flex items-center justify-between">
                   <label class="block text-xs font-medium text-zinc-300">Senha *</label>
                   ${
                     !isSignup
                       ? `<button
                            type="button"
                            data-auth-switch="recover"
                            class="text-xs font-medium text-brand transition hover:text-white"
                          >
                            Esqueci minha senha
                          </button>`
                       : ''
                   }
                 </div>
                 <input
                   name="password"
                   type="password"
                   required
                   minlength="${isSignup ? '8' : '6'}"
                   maxlength="100"
                   placeholder="${isSignup ? 'Mínimo de 8 caracteres' : 'Sua senha de acesso'}"
                   class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-brand focus:outline-none"
                 />
               </div>`
        }

        ${
          isSignup
            ? `<p class="text-[11px] leading-relaxed text-zinc-400">
                 Ao cadastrar sua barbearia, você declara ciência e concordância com os
                 <button
                   type="button"
                   data-open-legal="terms"
                   data-legal-return="signup"
                   class="font-medium text-brand underline transition hover:text-white"
                 >Termos de Uso</button>
                 e a
                 <button
                   type="button"
                   data-open-legal="privacy"
                   data-legal-return="signup"
                   class="font-medium text-brand underline transition hover:text-white"
                 >Política de Privacidade (LGPD)</button>.
               </p>`
            : ''
        }

        <div class="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-4">
          ${
            isRecover
              ? `<button
                   type="button"
                   data-auth-switch="login"
                   class="text-xs font-medium text-zinc-300 transition hover:text-white"
                 >
                   Voltar ao login
                 </button>`
              : '<span></span>'
          }
          <div class="flex items-center gap-2">
            <button
              type="button"
              data-modal-close
              class="rounded-xl border border-white/10 bg-[#1c1f27] px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white"
            >
              Cancelar
            </button>
            <button
              id="btn-submit-auth"
              type="submit"
              class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl bg-brand px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <i data-lucide="${isRecover ? 'mail' : 'log-in'}" class="h-3.5 w-3.5 shrink-0"></i>
              <span>${
                isRecover
                  ? 'Enviar Link'
                  : isSignup
                  ? 'Cadastrar e Criar Página'
                  : 'Entrar no Painel'
              }</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  `);
}

export function openPasswordUpdateModal() {
  showModalHtml(`
    <div class="flex items-center justify-between border-b border-white/10 px-5 py-4">
      <h3 id="modal-title" class="flex items-center gap-2 text-base font-semibold text-white">
        <i data-lucide="lock" class="h-4 w-4 text-brand"></i>
        <span>Definir Nova Senha</span>
      </h3>
      <button type="button" data-modal-close class="rounded-lg p-1 text-zinc-400 hover:bg-white/5 hover:text-white">
        <i data-lucide="x" class="h-4 w-4"></i>
      </button>
    </div>

    <form id="modal-password-update-form" class="space-y-4 p-5">
      <p class="text-xs leading-relaxed text-zinc-300">
        Digite e confirme sua nova senha de acesso ao Painel do Dono.
      </p>

      <div>
        <label class="mb-1.5 block text-xs font-medium text-zinc-300">Nova senha *</label>
        <input
          name="newPassword"
          type="password"
          required
          minlength="8"
          maxlength="100"
          placeholder="Mínimo de 8 caracteres"
          class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-brand focus:outline-none"
        />
      </div>

      <div>
        <label class="mb-1.5 block text-xs font-medium text-zinc-300">Confirmar nova senha *</label>
        <input
          name="confirmPassword"
          type="password"
          required
          minlength="8"
          maxlength="100"
          placeholder="Repita a nova senha"
          class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-brand focus:outline-none"
        />
      </div>

      <div class="flex justify-end gap-2 border-t border-white/10 pt-4">
        <button
          type="button"
          data-modal-close
          class="rounded-xl border border-white/10 bg-[#1c1f27] px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white"
        >
          Cancelar
        </button>
        <button
          id="btn-submit-new-password"
          type="submit"
          class="inline-flex items-center gap-1.5 rounded-xl bg-brand px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <i data-lucide="save" class="h-3.5 w-3.5"></i>
          <span>Salvar Nova Senha</span>
        </button>
      </div>
    </form>
  `);
}

export function openServiceModal(service = null) {
  const isEdit = Boolean(service);
  showModalHtml(`
    <div class="flex items-center justify-between border-b border-white/10 px-5 py-4">
      <h3 id="modal-title" class="text-base font-semibold text-white">
        ${isEdit ? 'Editar Corte / Serviço' : 'Novo Corte / Serviço'}
      </h3>
      <button type="button" data-modal-close class="rounded-lg p-1 text-zinc-400 hover:bg-white/5 hover:text-white">
        <i data-lucide="x" class="h-4 w-4"></i>
      </button>
    </div>

    <form id="modal-service-form" class="space-y-4 p-5">
      <input type="hidden" name="itemId" value="${escapeHtml(service?.id || '')}" />

      <div>
        <label class="mb-1.5 block text-xs font-medium text-zinc-300">Nome do corte/serviço *</label>
        <input
          name="name"
          type="text"
          required
          maxlength="60"
          value="${escapeHtml(service?.name || '')}"
          placeholder="Ex: Corte Degradê Navalhado"
          class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
        />
      </div>

      <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div>
          <label class="mb-1.5 block text-xs font-medium text-zinc-300">Categoria *</label>
          <select
            name="category"
            class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
          >
            ${SERVICE_CATEGORIES.map(
              (c) =>
                `<option value="${escapeHtml(c)}" ${
                  (service?.category || 'Cabelo') === c ? 'selected' : ''
                }>${escapeHtml(c)}</option>`
            ).join('')}
          </select>
        </div>

        <div>
          <label class="mb-1.5 block text-xs font-medium text-zinc-300">Preço (R$) *</label>
          <input
            name="price"
            type="number"
            min="0"
            step="0.01"
            required
            value="${service?.price ?? 50}"
            class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
          />
        </div>

        <div>
          <label class="mb-1.5 block text-xs font-medium text-zinc-300">Duração (min) *</label>
          <input
            name="durationMin"
            type="number"
            min="5"
            max="240"
            required
            value="${service?.durationMin ?? 30}"
            class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
          />
        </div>
      </div>

      <div>
        <label class="mb-1.5 block text-xs font-medium text-zinc-300">Descrição</label>
        <textarea
          name="description"
          rows="2"
          maxlength="180"
          placeholder="Detalhes do atendimento..."
          class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
        >${escapeHtml(service?.description || '')}</textarea>
      </div>

      <div class="flex justify-end gap-2 border-t border-white/10 pt-4">
        <button
          type="button"
          data-modal-close
          class="rounded-xl border border-white/10 bg-[#1c1f27] px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white"
        >
          Cancelar
        </button>
        <button
          type="submit"
          class="rounded-xl bg-brand px-4 py-2 text-xs font-semibold text-zinc-950 hover:brightness-110"
        >
          ${isEdit ? 'Salvar Alterações' : 'Adicionar Corte'}
        </button>
      </div>
    </form>
  `);
}

export function openProductModal(product = null) {
  const isEdit = Boolean(product);
  showModalHtml(`
    <div class="flex items-center justify-between border-b border-white/10 px-5 py-4">
      <h3 id="modal-title" class="text-base font-semibold text-white">
        ${isEdit ? 'Editar Produto' : 'Novo Produto'}
      </h3>
      <button type="button" data-modal-close class="rounded-lg p-1 text-zinc-400 hover:bg-white/5 hover:text-white">
        <i data-lucide="x" class="h-4 w-4"></i>
      </button>
    </div>

    <form id="modal-product-form" class="space-y-4 p-5">
      <input type="hidden" name="itemId" value="${escapeHtml(product?.id || '')}" />

      <div>
        <label class="mb-1.5 block text-xs font-medium text-zinc-300">Nome do produto *</label>
        <input
          name="name"
          type="text"
          required
          maxlength="70"
          value="${escapeHtml(product?.name || '')}"
          placeholder="Ex: Pomada Modeladora Matte"
          class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
        />
      </div>

      <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div>
          <label class="mb-1.5 block text-xs font-medium text-zinc-300">Categoria *</label>
          <select
            name="category"
            class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
          >
            ${PRODUCT_CATEGORIES.map(
              (c) =>
                `<option value="${escapeHtml(c)}" ${
                  (product?.category || 'Finalizadores') === c ? 'selected' : ''
                }>${escapeHtml(c)}</option>`
            ).join('')}
          </select>
        </div>

        <div>
          <label class="mb-1.5 block text-xs font-medium text-zinc-300">Preço (R$) *</label>
          <input
            name="price"
            type="number"
            min="0"
            step="0.01"
            required
            value="${product?.price ?? 45}"
            class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
          />
        </div>

        <div>
          <label class="mb-1.5 block text-xs font-medium text-zinc-300">Disponibilidade *</label>
          <select
            name="availability"
            class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
          >
            ${Object.values(PRODUCT_AVAILABILITY)
              .map(
                (a) =>
                  `<option value="${a.value}" ${
                    (product?.availability || 'in_stock') === a.value ? 'selected' : ''
                  }>${escapeHtml(a.label)}</option>`
              )
              .join('')}
          </select>
        </div>
      </div>

      <div>
        <label class="mb-1.5 block text-xs font-medium text-zinc-300">Descrição</label>
        <textarea
          name="description"
          rows="2"
          maxlength="180"
          placeholder="Modo de uso ou características..."
          class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3.5 py-2.5 text-sm text-white focus:border-brand focus:outline-none"
        >${escapeHtml(product?.description || '')}</textarea>
      </div>

      <div class="flex justify-end gap-2 border-t border-white/10 pt-4">
        <button
          type="button"
          data-modal-close
          class="rounded-xl border border-white/10 bg-[#1c1f27] px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white"
        >
          Cancelar
        </button>
        <button
          type="submit"
          class="rounded-xl bg-brand px-4 py-2 text-xs font-semibold text-zinc-950 hover:brightness-110"
        >
          ${isEdit ? 'Salvar Alterações' : 'Adicionar Produto'}
        </button>
      </div>
    </form>
  `);
}

export function openConfirmModal({ title, message, confirmLabel = 'Confirmar' }) {
  showModalHtml(`
    <div class="flex items-center justify-between border-b border-white/10 px-5 py-4">
      <h3 id="modal-title" class="text-base font-semibold text-white">${escapeHtml(title)}</h3>
      <button type="button" data-modal-close class="rounded-lg p-1 text-zinc-400 hover:bg-white/5 hover:text-white">
        <i data-lucide="x" class="h-4 w-4"></i>
      </button>
    </div>

    <div class="space-y-5 p-5">
      <p class="text-sm leading-relaxed text-zinc-300">${escapeHtml(message)}</p>

      <div class="flex justify-end gap-2 border-t border-white/10 pt-4">
        <button
          type="button"
          data-modal-close
          class="rounded-xl border border-white/10 bg-[#1c1f27] px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white"
        >
          Cancelar
        </button>
        <button
          id="btn-confirm-modal-action"
          type="button"
          class="rounded-xl bg-rose-500 px-4 py-2 text-xs font-semibold text-white transition hover:bg-rose-400"
        >
          ${escapeHtml(confirmLabel)}
        </button>
      </div>
    </div>
  `);
}

export function openShareModal({ shopName, shareUrl, isAuthenticatedOwner = false }) {
  showModalHtml(`
    <div class="flex items-center justify-between border-b border-white/10 px-5 py-4">
      <h3 id="modal-title" class="flex items-center gap-2 text-base font-semibold text-white">
        <i data-lucide="link" class="h-4 w-4 text-brand"></i>
        <span>Link Público da Barbearia</span>
      </h3>
      <button type="button" data-modal-close class="rounded-lg p-1 text-zinc-400 hover:bg-white/5 hover:text-white">
        <i data-lucide="x" class="h-4 w-4"></i>
      </button>
    </div>

    <div class="space-y-4 p-5">
      <p class="text-xs leading-relaxed text-zinc-300">
        Compartilhe este link com os clientes de <strong>${escapeHtml(
          shopName
        )}</strong>. Ele abre diretamente a <strong>Página Pública do Cliente (Fila ao Vivo &amp; Vitrine)</strong> sem exigir login.
      </p>

      <div class="flex items-center gap-2">
        <input
          id="share-url-input"
          type="text"
          readonly
          value="${escapeHtml(shareUrl)}"
          class="w-full rounded-xl border border-white/10 bg-[#1c1f27] px-3 py-2.5 text-xs text-zinc-200 focus:border-brand focus:outline-none"
        />
        <button
          id="btn-copy-share-url"
          type="button"
          class="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-brand px-3.5 py-2.5 text-xs font-semibold text-zinc-950 transition hover:brightness-110"
        >
          <i data-lucide="copy" class="h-3.5 w-3.5"></i>
          <span>Copiar</span>
        </button>
      </div>

      <div class="flex justify-end gap-2 border-t border-white/10 pt-4">
        <button
          type="button"
          data-modal-close
          class="rounded-xl border border-white/10 bg-[#1c1f27] px-4 py-2 text-xs font-medium text-zinc-300 hover:text-white"
        >
          Fechar
        </button>
        ${
          isAuthenticatedOwner
            ? `<button
                 id="btn-preview-client-mode"
                 type="button"
                 class="inline-flex items-center gap-1.5 rounded-xl border border-brand/40 bg-brand/10 px-4 py-2 text-xs font-semibold text-brand transition hover:bg-brand/20"
               >
                 <i data-lucide="eye" class="h-3.5 w-3.5"></i>
                 <span>Ver Página do Cliente</span>
               </button>`
            : ''
        }
      </div>
    </div>
  `);
}

export function openLegalModal({ doc = 'terms', returnToAuthMode = null } = {}) {
  const isPrivacy = doc === 'privacy';
  const returnAttr = returnToAuthMode
    ? ` data-legal-return="${escapeHtml(returnToAuthMode)}"`
    : '';
  const modalTitle = isPrivacy ? 'Política de Privacidade (LGPD)' : 'Termos de Uso';

  const legalBodyHtml = isPrivacy
    ? `
      <p>
        <strong>1. Controladoria e Dados Tratados (Lei nº 13.709/2018):</strong>
        Tratamos apenas os dados estritamente necessários à operação do serviço (princípio da minimização):
        (a) <em>Proprietários:</em> e-mail, senha criptografada e dados comerciais da barbearia;
        (b) <em>Clientes finais na fila:</em> primeiro nome ou apelido, serviço selecionado e observação opcional informados voluntariamente, sem exigir criação de conta, CPF ou telefone do cliente final.
      </p>
      <p>
        <strong>2. Processamento de Pagamentos:</strong>
        Dados de cartão e faturamento são coletados e processados diretamente pelo <strong>Stripe</strong> em ambiente certificado PCI-DSS. O BarberQueue não armazena números completos de cartão nem códigos de segurança.
      </p>
      <p>
        <strong>3. Segurança e Isolamento Multi-Tenant:</strong>
        Os dados são protegidos por criptografia em trânsito (HTTPS/TLS) e controle de acesso por linha (Row Level Security — RLS). Observações de atendimento ficam restritas ao proprietário da barbearia e nunca são vendidas ou compartilhadas para fins publicitários.
      </p>
      <p>
        <strong>4. Direitos do Titular (Art. 18 da LGPD):</strong>
        Proprietários e clientes podem solicitar confirmação de tratamento, acesso, retificação, remoção da fila ou exclusão de seus dados pessoais diretamente pelo painel da barbearia ou junto ao responsável pelo estabelecimento.
      </p>
      <p>
        <strong>5. Armazenamento Local (<code>localStorage</code>) e Cookies:</strong>
        O BarberQueue não utiliza cookies de rastreamento, perfilamento ou publicidade. O armazenamento local do navegador (<code>localStorage</code>) é utilizado exclusivamente para manter a sessão autenticada do proprietário e preferências operacionais essenciais.
      </p>
    `
    : `
      <p>
        <strong>1. Objeto:</strong>
        O BarberQueue é uma plataforma SaaS de gestão de fila digital por ordem de chegada (FIFO) com previsão automática de espera e vitrine online para barbearias.
      </p>
      <p>
        <strong>2. Conta do Proprietário:</strong>
        O titular da barbearia é responsável pela veracidade das informações cadastradas, confidencialidade de sua senha e uso adequado da página pública compartilhada com seus clientes.
      </p>
      <p>
        <strong>3. Planos, Assinatura e Cancelamento:</strong>
        O acesso operacional ao painel e à fila pública requer assinatura ativa nos planos
        <strong>Mensal (R$ 25,00/mês)</strong> ou <strong>Anual (R$ 200,00/ano)</strong>, processada pelo <strong>Stripe</strong>.
        A troca de plano e o cancelamento podem ser feitos a qualquer momento no Stripe Customer Portal, permanecendo o acesso liberado até o término do ciclo já pago, assegurado o direito de arrependimento em até 7 dias na primeira contratação (art. 49 do CDC).
      </p>
      <p>
        <strong>4. Uso Aceitável e Disponibilidade:</strong>
        O sistema conta com proteções automáticas anti-spam e limites operacionais para preservar a estabilidade. É vedado o uso da plataforma para conteúdos ilícitos ou abusivos.
      </p>
    `;

  showModalHtml(`
    <div class="flex items-center justify-between border-b border-white/10 px-5 py-4">
      <h3 id="modal-title" class="flex items-center gap-2 text-base font-semibold text-white">
        <i data-lucide="shield-check" class="h-4 w-4 text-brand"></i>
        <span>${escapeHtml(modalTitle)}</span>
      </h3>
      <button type="button" data-modal-close class="rounded-lg p-1 text-zinc-400 hover:bg-white/5 hover:text-white">
        <i data-lucide="x" class="h-4 w-4"></i>
      </button>
    </div>

    <div class="p-5 space-y-4">
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 rounded-xl border border-white/10 bg-[#1c1f27] p-1">
        <button
          type="button"
          data-open-legal="terms"${returnAttr}
          class="rounded-lg py-2 text-xs font-semibold transition ${
            !isPrivacy ? 'bg-brand text-zinc-950' : 'text-zinc-300 hover:text-white'
          }"
        >
          Termos de Uso
        </button>
        <button
          type="button"
          data-open-legal="privacy"${returnAttr}
          class="rounded-lg py-2 text-xs font-semibold transition ${
            isPrivacy ? 'bg-brand text-zinc-950' : 'text-zinc-300 hover:text-white'
          }"
        >
          Política de Privacidade (LGPD)
        </button>
      </div>

      <div class="max-h-96 space-y-3 overflow-y-auto rounded-xl border border-white/10 bg-[#1c1f27] p-4 text-xs leading-relaxed text-zinc-300">
        ${legalBodyHtml}
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-4">
        ${
          returnToAuthMode
            ? `<button
                 type="button"
                 data-auth-switch="${escapeHtml(returnToAuthMode)}"
                 class="text-xs font-medium text-brand transition hover:text-white"
               >
                 Voltar ao cadastro
               </button>`
            : '<span></span>'
        }
        <button
          type="button"
          data-modal-close
          class="rounded-xl bg-brand px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:brightness-110"
        >
          Entendi e Fechar
        </button>
      </div>
    </div>
  `);
}

