export const STORAGE_KEY = 'barberqueue_state_v1';
export const CLIENT_TICKETS_KEY = 'barberqueue_client_entries_v1';

export const ACCENT_PALETTE = {
  amber: { id: 'amber', name: 'Âmbar Dourado', hex: '#d97706', rgb: '217 119 6' },
  copper: { id: 'copper', name: 'Cobre Clássico', hex: '#ea580c', rgb: '234 88 12' },
  emerald: { id: 'emerald', name: 'Verde Navalha', hex: '#10b981', rgb: '16 185 129' },
  crimson: { id: 'crimson', name: 'Vermelho Barber', hex: '#dc2626', rgb: '220 38 38' },
  steel: { id: 'steel', name: 'Azul Aço', hex: '#0284c7', rgb: '2 132 199' },
  champagne: { id: 'champagne', name: 'Ouro Champagne', hex: '#ca8a04', rgb: '202 138 4' },
};

export const SERVICE_CATEGORIES = ['Cabelo', 'Barba', 'Combo', 'Acabamento'];

export const PRODUCT_CATEGORIES = ['Finalizadores', 'Barba', 'Cabelo', 'Acessórios'];

export const PRODUCT_AVAILABILITY = {
  in_stock: { value: 'in_stock', label: 'Em estoque' },
  low_stock: { value: 'low_stock', label: 'Últimas unidades' },
  out_of_stock: { value: 'out_of_stock', label: 'Esgotado' },
};

const RAW_DEFAULT_AVATAR_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="none">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="256" y2="256" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#1e222b"/>
      <stop offset="100%" stop-color="#0f1116"/>
    </linearGradient>
    <linearGradient id="gold" x1="56" y1="56" x2="200" y2="200" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#fbbf24"/>
      <stop offset="100%" stop-color="#b45309"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" fill="url(#bg)"/>
  <circle cx="128" cy="128" r="102" stroke="url(#gold)" stroke-width="3" stroke-opacity="0.45" stroke-dasharray="6 6"/>
  <circle cx="128" cy="128" r="88" stroke="#f8fafc" stroke-width="1.5" stroke-opacity="0.12"/>
  <g stroke="url(#gold)" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round">
    <path d="M84 82L172 174"/>
    <path d="M172 82L84 174"/>
    <circle cx="76" cy="176" r="15"/>
    <circle cx="180" cy="176" r="15"/>
  </g>
  <rect x="116" y="54" width="24" height="28" rx="6" fill="#14161b" stroke="#f8fafc" stroke-opacity="0.2" stroke-width="2"/>
  <path d="M120 62L136 68M120 71L136 77" stroke="url(#gold)" stroke-width="3" stroke-linecap="round"/>
</svg>
`.trim();

export const DEFAULT_AVATAR_SVG_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(RAW_DEFAULT_AVATAR_SVG)}`;

export function createDefaultState(now = Date.now()) {
  const min = 60_000;

  return {
    shop: {
      name: 'Barbearia Navalha & Brasa',
      slogan: 'Corte preciso, conversa boa e fila transparente.',
      address: 'Rua Augusta, 1420 — Consolação, São Paulo',
      phone: '(11) 98765-4321',
      hours: 'Ter a Sáb · 09h às 20h',
      barbersCount: 2,
      isOpen: true,
      accentColor: 'amber',
      avatarDataUrl: null,
      showProducts: true,
    },
    services: [
      {
        id: 'srv-1',
        name: 'Corte Clássico / Degradê',
        category: 'Cabelo',
        description: 'Corte na tesoura ou máquina com acabamento na navalha e lavagem opcional.',
        price: 55,
        durationMin: 35,
      },
      {
        id: 'srv-2',
        name: 'Barba Completa na Toalha Quente',
        category: 'Barba',
        description: 'Modelagem, vapor de toalha quente, navalha e balm hidratante.',
        price: 45,
        durationMin: 25,
      },
      {
        id: 'srv-3',
        name: 'Combo Corte + Barba',
        category: 'Combo',
        description: 'Pacote completo de corte personalizado e barba alinhada na toalha quente.',
        price: 90,
        durationMin: 55,
      },
      {
        id: 'srv-4',
        name: 'Corte Máquina (1 Pente)',
        category: 'Cabelo',
        description: 'Corte rápido uniforme na máquina com pezinho marcado na navalha.',
        price: 35,
        durationMin: 20,
      },
      {
        id: 'srv-5',
        name: 'Pezinho & Sobrancelha',
        category: 'Acabamento',
        description: 'Contorno limpo na navalha e alinhamento discreto de sobrancelha.',
        price: 25,
        durationMin: 15,
      },
      {
        id: 'srv-6',
        name: 'Combo Executivo Premium',
        category: 'Combo',
        description: 'Corte, barba na toalha quente, esfoliação facial e finalização com pomada.',
        price: 115,
        durationMin: 65,
      },
    ],
    products: [
      {
        id: 'prd-1',
        name: 'Pomada Matte Efeito Seco 85g',
        category: 'Finalizadores',
        description: 'Fixação alta sem brilho, ideal para topetes e textura natural o dia todo.',
        price: 58,
        availability: 'in_stock',
      },
      {
        id: 'prd-2',
        name: 'Óleo para Barba Cedro & Bergamota 30ml',
        category: 'Barba',
        description: 'Hidrata os fios e acalma a pele abaixo da barba com aroma amadeirado leve.',
        price: 49,
        availability: 'in_stock',
      },
      {
        id: 'prd-3',
        name: 'Shampoo Fortalecedor Mentolado 250ml',
        category: 'Cabelo',
        description: 'Limpeza profunda refrescante para uso diário em cabelo e barba.',
        price: 44,
        availability: 'low_stock',
      },
      {
        id: 'prd-4',
        name: 'Pente de Madeira Anti-Estática',
        category: 'Acessórios',
        description: 'Dentes largos para alinhar barba e cabelo sem quebrar os fios.',
        price: 32,
        availability: 'out_of_stock',
      },
    ],
    queue: [
      {
        id: 'q-1',
        customerName: 'Lucas Andrade',
        serviceId: 'srv-1',
        serviceName: 'Corte Clássico / Degradê',
        price: 55,
        durationMin: 35,
        notes: 'Disfarçado baixo na lateral',
        status: 'in_service',
        joinedAt: now - 25 * min,
        startedAt: now - 15 * min,
      },
      {
        id: 'q-2',
        customerName: 'Rafael Costa',
        serviceId: 'srv-3',
        serviceName: 'Combo Corte + Barba',
        price: 90,
        durationMin: 55,
        notes: '',
        status: 'in_service',
        joinedAt: now - 20 * min,
        startedAt: now - 10 * min,
      },
      {
        id: 'q-3',
        customerName: 'Matheus Oliveira',
        serviceId: 'srv-2',
        serviceName: 'Barba Completa na Toalha Quente',
        price: 45,
        durationMin: 25,
        notes: 'Só alinhar o cavanhaque',
        status: 'waiting',
        joinedAt: now - 8 * min,
        startedAt: null,
      },
      {
        id: 'q-4',
        customerName: 'Bruno Almeida',
        serviceId: 'srv-1',
        serviceName: 'Corte Clássico / Degradê',
        price: 55,
        durationMin: 35,
        notes: '',
        status: 'waiting',
        joinedAt: now - 3 * min,
        startedAt: null,
      },
    ],
    stats: {
      completedToday: 6,
      revenueToday: 385,
    },
  };
}
