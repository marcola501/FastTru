/**
 * Pure M/D/k FIFO queue scheduling algorithm (RF03) and formatting utilities.
 */

export function computeQueueSchedule(queue = [], barbersCount = 1, now = Date.now()) {
  const k = Math.max(1, Math.floor(Number(barbersCount) || 1));
  const safeQueue = Array.isArray(queue) ? queue : [];

  const inServiceRaw = safeQueue
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => entry && entry.status === 'in_service')
    .sort((a, b) => {
      const aStart = Number(a.entry.startedAt) || Number(a.entry.joinedAt) || 0;
      const bStart = Number(b.entry.startedAt) || Number(b.entry.joinedAt) || 0;
      if (aStart !== bStart) return aStart - bStart;
      return a.idx - b.idx;
    });

  const inService = inServiceRaw.map(({ entry }) => {
    const durationMin = Math.max(1, Number(entry.durationMin) || 1);
    const startTs = Number(entry.startedAt) || now;
    const rawEnd = startTs + durationMin * 60_000;
    const remainingMin = Math.max(0, Math.ceil((rawEnd - now) / 60_000));
    const estimatedEndAt = Math.max(now, rawEnd);

    return {
      ...entry,
      durationMin,
      remainingMin,
      estimatedEndAt,
    };
  });

  const waitingRaw = safeQueue
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => entry && entry.status === 'waiting')
    .sort((a, b) => {
      const aJoin = Number(a.entry.joinedAt) || 0;
      const bJoin = Number(b.entry.joinedAt) || 0;
      if (aJoin !== bJoin) return aJoin - bJoin;
      return a.idx - b.idx;
    });

  const activeRem = inService.map((item) => item.remainingMin).sort((a, b) => a - b);
  let chairs;
  if (activeRem.length < k) {
    chairs = [...new Array(k - activeRem.length).fill(0), ...activeRem];
  } else {
    chairs = activeRem.slice(-k);
  }

  const waiting = waitingRaw.map(({ entry }, idx) => {
    let minIdx = 0;
    for (let i = 1; i < chairs.length; i += 1) {
      if (chairs[i] < chairs[minIdx]) {
        minIdx = i;
      }
    }

    const waitMin = chairs[minIdx];
    const durationMin = Math.max(1, Number(entry.durationMin) || 1);
    const estimatedStartAt = now + waitMin * 60_000;
    const estimatedEndAt = estimatedStartAt + durationMin * 60_000;

    chairs[minIdx] = waitMin + durationMin;

    return {
      ...entry,
      durationMin,
      position: idx + 1,
      estimatedWaitMin: waitMin,
      estimatedStartAt,
      estimatedEndAt,
    };
  });

  const nextClientWaitMin = Math.min(...chairs);
  const nextClientStartAt = now + nextClientWaitMin * 60_000;

  return {
    barbersCount: k,
    inService,
    waiting,
    waitingCount: waiting.length,
    totalActiveCount: inService.length + waiting.length,
    nextClientWaitMin,
    nextClientStartAt,
  };
}

export function previewNewEntry(schedule, service, now = Date.now()) {
  const durationMin = Math.max(1, Number(service?.durationMin) || 30);
  const waitMin = Math.max(0, Number(schedule?.nextClientWaitMin) || 0);
  const estimatedStartAt = Number(schedule?.nextClientStartAt) || now + waitMin * 60_000;
  const estimatedEndAt = estimatedStartAt + durationMin * 60_000;

  return {
    estimatedWaitMin: waitMin,
    estimatedStartAt,
    durationMin,
    estimatedEndAt,
  };
}

export function formatCurrencyBRL(value) {
  const num = Number(value) || 0;
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(num);
}

export function formatClock(timestamp) {
  const date = new Date(Number(timestamp) || Date.now());
  return date.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatWaitLabel(minutes) {
  const mins = Math.max(0, Math.round(Number(minutes) || 0));
  if (mins === 0) return 'Atendimento imediato';
  if (mins < 60) return `~${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (rem === 0) return `~${hours}h`;
  return `~${hours}h ${rem}min`;
}

export function slugify(text) {
  return String(text || 'barbearia')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'barbearia';
}
