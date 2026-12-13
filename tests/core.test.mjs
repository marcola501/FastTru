import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  computeQueueSchedule,
  formatCurrencyBRL,
  formatWaitLabel,
  previewNewEntry,
  slugify,
} from '../js/queueAlgorithm.js';
import { ACTIONS, ROLES, assertPermission, canPerform } from '../js/rbac.js';
import { loadClientTickets, loadState, saveClientTickets, saveState } from '../js/storage.js';
import { createDefaultState } from '../js/constants.js';
import { LUCIDE_ICONS } from '../js/icons.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIN = 60_000;

test('M/D/k: single chair (k=1) accumulates FIFO waits sequentially', () => {
  const now = 1_700_000_000_000;
  const queue = [
    {
      id: '1',
      customerName: 'Ana',
      serviceName: 'Corte',
      price: 50,
      durationMin: 30,
      status: 'in_service',
      joinedAt: now - 20 * MIN,
      startedAt: now - 10 * MIN, // 20 min remaining
    },
    {
      id: '2',
      customerName: 'Beto',
      serviceName: 'Corte',
      price: 50,
      durationMin: 35,
      status: 'waiting',
      joinedAt: now - 5 * MIN,
      startedAt: null,
    },
    {
      id: '3',
      customerName: 'Caio',
      serviceName: 'Barba',
      price: 40,
      durationMin: 25,
      status: 'waiting',
      joinedAt: now - 2 * MIN,
      startedAt: null,
    },
  ];

  const schedule = computeQueueSchedule(queue, 1, now);
  assert.equal(schedule.inService.length, 1);
  assert.equal(schedule.inService[0].remainingMin, 20);

  assert.equal(schedule.waiting.length, 2);
  assert.equal(schedule.waiting[0].position, 1);
  assert.equal(schedule.waiting[0].customerName, 'Beto');
  assert.equal(schedule.waiting[0].estimatedWaitMin, 20);
  assert.equal(schedule.waiting[0].estimatedStartAt, now + 20 * MIN);

  assert.equal(schedule.waiting[1].position, 2);
  assert.equal(schedule.waiting[1].customerName, 'Caio');
  assert.equal(schedule.waiting[1].estimatedWaitMin, 55);
  assert.equal(schedule.waiting[1].estimatedStartAt, now + 55 * MIN);

  assert.equal(schedule.nextClientWaitMin, 80);
});

test('M/D/k: multi-chair with free chair gives immediate 0 min wait for first waiting client', () => {
  const now = 1_700_000_000_000;
  const queue = [
    {
      id: '1',
      customerName: 'Ativo 1',
      durationMin: 40,
      status: 'in_service',
      joinedAt: now - 25 * MIN,
      startedAt: now - 10 * MIN, // 30 min remaining
    },
    {
      id: '2',
      customerName: 'Espera 1',
      durationMin: 25,
      status: 'waiting',
      joinedAt: now - 4 * MIN,
      startedAt: null,
    },
    {
      id: '3',
      customerName: 'Espera 2',
      durationMin: 20,
      status: 'waiting',
      joinedAt: now - 2 * MIN,
      startedAt: null,
    },
  ];

  // 2 active barbers, 1 busy (30m), 1 free (0m)
  const schedule = computeQueueSchedule(queue, 2, now);
  assert.equal(schedule.waiting[0].estimatedWaitMin, 0);
  assert.equal(schedule.waiting[1].estimatedWaitMin, 25); // free chair becomes 25m < 30m
  assert.equal(schedule.nextClientWaitMin, 30); // chair 1 has 30m, chair 2 has 25+20=45m
});

test('M/D/k: allocates waiting clients FIFO to whichever busy chair frees earliest', () => {
  const now = 1_700_000_000_000;
  const queue = [
    {
      id: 'c1',
      customerName: 'Chair A',
      durationMin: 30,
      status: 'in_service',
      joinedAt: now - 30 * MIN,
      startedAt: now - 20 * MIN, // 10 min left
    },
    {
      id: 'c2',
      customerName: 'Chair B',
      durationMin: 50,
      status: 'in_service',
      joinedAt: now - 25 * MIN,
      startedAt: now - 15 * MIN, // 35 min left
    },
    {
      id: 'c3',
      customerName: 'Chair C',
      durationMin: 20,
      status: 'in_service',
      joinedAt: now - 10 * MIN,
      startedAt: now - 5 * MIN, // 15 min left
    },
    {
      id: 'w1',
      customerName: 'Primeiro',
      durationMin: 20,
      status: 'waiting',
      joinedAt: now - 4 * MIN,
    },
    {
      id: 'w2',
      customerName: 'Segundo',
      durationMin: 25,
      status: 'waiting',
      joinedAt: now - 3 * MIN,
    },
    {
      id: 'w3',
      customerName: 'Terceiro',
      durationMin: 15,
      status: 'waiting',
      joinedAt: now - 2 * MIN,
    },
  ];

  // Chairs initially: [10, 15, 35]
  // w1 (20m) -> chair@10 => wait 10, chair becomes 30 -> [30, 15, 35]
  // w2 (25m) -> chair@15 => wait 15, chair becomes 40 -> [30, 40, 35]
  // w3 (15m) -> chair@30 => wait 30, chair becomes 45 -> [45, 40, 35]
  // Next client => min(45, 40, 35) = 35
  const schedule = computeQueueSchedule(queue, 3, now);
  assert.equal(schedule.waiting[0].estimatedWaitMin, 10);
  assert.equal(schedule.waiting[1].estimatedWaitMin, 15);
  assert.equal(schedule.waiting[2].estimatedWaitMin, 30);
  assert.equal(schedule.nextClientWaitMin, 35);
});

test('M/D/k: elapsed in_service clamps remainingMin to 0 and previewNewEntry calculates correctly', () => {
  const now = 1_700_000_000_000;
  const queue = [
    {
      id: 'old',
      customerName: 'Atrasado',
      durationMin: 20,
      status: 'in_service',
      joinedAt: now - 40 * MIN,
      startedAt: now - 35 * MIN, // elapsed 15m ago
    },
  ];

  const schedule = computeQueueSchedule(queue, 1, now);
  assert.equal(schedule.inService[0].remainingMin, 0);
  assert.equal(schedule.inService[0].estimatedEndAt, now);

  const preview = previewNewEntry(schedule, { durationMin: 45 }, now);
  assert.equal(preview.estimatedWaitMin, 0);
  assert.equal(preview.estimatedStartAt, now);
  assert.equal(preview.durationMin, 45);
  assert.equal(preview.estimatedEndAt, now + 45 * MIN);
});

test('M/D/k: handles reducing barbersCount below active in_service count', () => {
  const now = 1_700_000_000_000;
  const queue = [
    { id: 'a1', customerName: 'A1', durationMin: 30, status: 'in_service', startedAt: now - 25 * MIN }, // 5m
    { id: 'a2', customerName: 'A2', durationMin: 30, status: 'in_service', startedAt: now - 20 * MIN }, // 10m
    { id: 'a3', customerName: 'A3', durationMin: 30, status: 'in_service', startedAt: now - 10 * MIN }, // 20m
    { id: 'w1', customerName: 'W1', durationMin: 15, status: 'waiting', joinedAt: now - 1 * MIN },
  ];

  const schedule = computeQueueSchedule(queue, 2, now);
  // 3 active with remaining [5, 10, 20] and k=2 => takes top 2 [10, 20]
  assert.equal(schedule.waiting[0].estimatedWaitMin, 10);
});

test('Formatting helpers formatCurrencyBRL, formatWaitLabel, slugify work cleanly', () => {
  assert.match(formatCurrencyBRL(55), /R\$\s*55,00/);
  assert.equal(formatWaitLabel(0), 'Atendimento imediato');
  assert.equal(formatWaitLabel(25), '~25 min');
  assert.equal(formatWaitLabel(75), '~1h 15min');
  assert.equal(slugify('Barbearia Navalha & Brasa!'), 'barbearia-navalha-brasa');
});

test('RBAC: client cannot perform any administrative action', () => {
  const adminActions = [
    ACTIONS.UPDATE_SHOP,
    ACTIONS.TOGGLE_QUEUE,
    ACTIONS.MANAGE_SERVICES,
    ACTIONS.MANAGE_PRODUCTS,
    ACTIONS.CALL_CUSTOMER,
    ACTIONS.COMPLETE_CUSTOMER,
    ACTIONS.REMOVE_CUSTOMER,
  ];

  for (const action of adminActions) {
    assert.equal(canPerform(ROLES.CLIENT, action, { isOpen: true }), false);
    assert.throws(() => assertPermission(ROLES.CLIENT, action, { isOpen: true }));
    assert.equal(canPerform(ROLES.OWNER, action, { isOpen: false }), true);
  }
});

test('RBAC: JOIN_QUEUE allowed for client only when queue is open', () => {
  assert.equal(canPerform(ROLES.CLIENT, ACTIONS.JOIN_QUEUE, { isOpen: true }), true);
  assert.equal(canPerform(ROLES.CLIENT, ACTIONS.JOIN_QUEUE, { isOpen: false }), false);
  assert.throws(() => assertPermission(ROLES.CLIENT, ACTIONS.JOIN_QUEUE, { isOpen: false }));

  assert.equal(canPerform(ROLES.OWNER, ACTIONS.JOIN_QUEUE, { isOpen: true }), true);
  assert.equal(canPerform(ROLES.OWNER, ACTIONS.JOIN_QUEUE, { isOpen: false }), false);
});

test('Storage: round-trip saveState/loadState and client tickets', () => {
  const map = new Map();
  const mockStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };

  const state = createDefaultState(1_700_000_000_000);
  state.shop.name = 'Barbearia Teste';
  state.shop.barbersCount = 3;

  const saved = saveState(state, mockStorage);
  assert.equal(saved, true);

  const loaded = loadState(mockStorage);
  assert.equal(loaded.shop.name, 'Barbearia Teste');
  assert.equal(loaded.shop.barbersCount, 3);
  assert.ok(Array.isArray(loaded.services));
  assert.ok(Array.isArray(loaded.products));
  assert.ok(Array.isArray(loaded.queue));
  assert.equal(typeof loaded.stats.completedToday, 'number');

  assert.equal(saveClientTickets(['q-99'], mockStorage), true);
  assert.deepEqual(loadClientTickets(mockStorage), ['q-99']);
});

test('Storage: resilient try/catch on QuotaExceededError and corrupted JSON', () => {
  const throwingStorage = {
    getItem: () => '{corrupted-json',
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };

  const state = createDefaultState(1_700_000_000_000);
  assert.equal(saveState(state, throwingStorage), false);

  const loaded = loadState(throwingStorage);
  assert.equal(typeof loaded.shop.name, 'string');
  assert.ok(loaded.services.length > 0);
});

test('CSS coverage: every utility class in index.html and js/ui.js exists in css/tailwind.css', () => {
  const tailwindCss = fs.readFileSync(path.join(ROOT_DIR, 'css/tailwind.css'), 'utf8');
  const definedClasses = new Set();

  // Extract class selectors and unescape CSS escapes (e.g. \. \[ \] \# \: \/ \( \))
  for (const match of tailwindCss.matchAll(/\.((?:\\.|[a-zA-Z0-9_-])+)/g)) {
    const raw = match[1].replace(/\\(.)/g, '$1');
    definedClasses.add(raw);
  }

  const stylesCss = fs.readFileSync(path.join(ROOT_DIR, 'css/styles.css'), 'utf8');
  const swatchClasses = [
    'swatch-amber',
    'swatch-copper',
    'swatch-emerald',
    'swatch-crimson',
    'swatch-steel',
    'swatch-champagne',
  ];
  for (const sw of swatchClasses) {
    assert.match(stylesCss, new RegExp(`\\.${sw}\\b`), `Missing .${sw} in css/styles.css`);
  }

  const customClasses = new Set([
    'shop-cover',
    'animate-panel',
    'animate-toast',
    'no-scrollbar',
    'dark',
    ...swatchClasses,
  ]);
  const usedClasses = new Set();

  const collectTokensFromString = (str) => {
    for (const tok of str.split(/\s+/)) {
      if (tok && !customClasses.has(tok) && !tok.includes('$') && !tok.includes('{') && !tok.includes('}')) {
        usedClasses.add(tok);
      }
    }
  };

  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  for (const m of indexHtml.matchAll(/class="([^"]+)"/g)) {
    collectTokensFromString(m[1]);
  }

  const uiJs = fs.readFileSync(path.join(ROOT_DIR, 'js/ui.js'), 'utf8');
  // Strip `const icons = { ... };` block so icon names aren't matched by style map regex
  const uiWithoutIcons = uiJs.replace(/const icons = \{[\s\S]*?\};/g, '');
  // Extract class="..." / className = `...` by scanning quotes carefully
  const classAttrRegex = /(?:class=|className\s*=\s*)/g;
  let match;
  while ((match = classAttrRegex.exec(uiWithoutIcons)) !== null) {
    let idx = match.index + match[0].length;
    const quote = uiWithoutIcons[idx];
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    idx += 1;
    let rawAttr = '';
    while (idx < uiWithoutIcons.length && uiWithoutIcons[idx] !== quote) {
      if (uiWithoutIcons[idx] === '$' && uiWithoutIcons[idx + 1] === '{') {
        idx += 2;
        let depth = 1;
        let expr = '';
        while (idx < uiWithoutIcons.length && depth > 0) {
          if (uiWithoutIcons[idx] === '{') depth += 1;
          else if (uiWithoutIcons[idx] === '}') depth -= 1;
          if (depth > 0) expr += uiWithoutIcons[idx];
          idx += 1;
        }
        for (const q of expr.matchAll(/'([^']+)'/g)) {
          collectTokensFromString(q[1]);
        }
        rawAttr += ' ';
      } else {
        rawAttr += uiWithoutIcons[idx];
        idx += 1;
      }
    }
    collectTokensFromString(rawAttr);
  }

  // Collect explicit style/class map strings in ui.js
  for (const m of uiWithoutIcons.matchAll(/(?:activeCls|inactiveCls|toggleBtnCls|success|error|warning|info|in_stock|low_stock|out_of_stock)\s*[:=]\s*'([^']+)'/g)) {
    collectTokensFromString(m[1]);
  }

  const missing = [...usedClasses].filter((cls) => !definedClasses.has(cls));
  assert.deepEqual(missing, [], `Missing Tailwind utility classes: ${missing.join(', ')}`);
});

test('Icon coverage: every Lucide icon referenced in index.html and js/ui.js exists in js/icons.js', () => {
  const usedIcons = new Set();
  const files = [
    fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8'),
    fs.readFileSync(path.join(ROOT_DIR, 'js/ui.js'), 'utf8'),
  ];

  for (const content of files) {
    for (const m of content.matchAll(/data-lucide="([a-z0-9-]+)"/g)) {
      usedIcons.add(m[1]);
    }
  }

  // Dynamic icons referenced in ui.js objects/ternaries
  const dynamicIcons = [
    'check-circle-2',
    'alert-circle',
    'alert-triangle',
    'info',
    'list-ordered',
    'scissors',
    'sliders-horizontal',
    'shopping-bag',
    'lock',
    'unlock',
    'eye',
    'eye-off',
  ];
  for (const icon of dynamicIcons) {
    usedIcons.add(icon);
  }

  const missing = [...usedIcons].filter((name) => !Object.prototype.hasOwnProperty.call(LUCIDE_ICONS, name));
  assert.deepEqual(missing, [], `Missing Lucide SVG icons: ${missing.join(', ')}`);
});

