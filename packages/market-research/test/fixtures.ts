import { createResearchPacket, type ResearchPacket, type TaskInput } from '../src/index.ts';

export const createdAt = '2026-09-16T06:00:00Z';

export const lampTask: TaskInput = {
  id: 'task-lamp',
  subject: { namespace: 'inventory', id: 'item-42' },
  related: [{ role: 'variant', ref: { namespace: 'inventory', id: 'item-42-blue' } }],
  title: 'Brass desk lamp, blue shade',
  questions: ['What do comparable lamps sell for?'],
  knownFacts: [
    {
      key: 'listing.price',
      value: '42.00',
      observedAt: '2026-09-16T05:00:00Z',
      source: { label: 'Own catalog', url: 'https://catalog.example.com/items/42' },
    },
  ],
};

export const clockTask: TaskInput = {
  id: 'task-clock',
  subject: { namespace: 'inventory', id: 'item-77' },
  title: 'Mantel clock',
  constraints: { currencies: ['USD'] },
};

export function packet(tasks: TaskInput[] = [lampTask, clockTask]): ResearchPacket {
  return createResearchPacket({ tasks, createdAt });
}

export function evidence(id = 'ev-1', extra: Record<string, unknown> = {}) {
  return {
    id,
    kind: 'web_page',
    url: `https://market.example.net/listings/${id}`,
    retrievedAt: '2026-09-16T07:00:00Z',
    ...extra,
  };
}

export function soldComparable(id: string, price: string | null, extra: Record<string, unknown> = {}) {
  return {
    id,
    kind: 'sold',
    market: 'Example Auctions',
    price,
    priceCertainty: price === null ? 'unknown' : 'exact',
    currency: 'USD',
    lotSize: 1,
    soldAt: '2026-09-10',
    evidenceIds: ['ev-1'],
    match: { quality: 'close', reasons: ['Same maker and model'] },
    ...extra,
  };
}

export function lampRecord(p: ResearchPacket, extra: Record<string, unknown> = {}) {
  const task = p.tasks.find((candidate) => candidate.id === 'task-lamp')!;
  return {
    taskId: task.id,
    subject: task.subject,
    status: 'complete',
    facts: [{ id: 'fact-1', key: 'sold.price', value: '45.00', evidenceIds: ['ev-1'] }],
    claims: [
      { id: 'claim-1', key: 'demand', value: 'steady', confidence: 0.6, basis: { evidenceIds: ['ev-1'], factIds: ['fact-1'] } },
    ],
    comparables: [soldComparable('sold-1', '45.00')],
    ...extra,
  };
}

export function clockRecord(p: ResearchPacket, extra: Record<string, unknown> = {}) {
  const task = p.tasks.find((candidate) => candidate.id === 'task-clock')!;
  return { taskId: task.id, subject: task.subject, status: 'not_found', ...extra };
}

export function result(p: ResearchPacket, records: unknown[], extra: Record<string, unknown> = {}) {
  return {
    format: 'market-research.result',
    version: '2.0',
    packet: { id: p.id, contentHash: p.contentHash },
    resultId: 'result-1',
    completedAt: '2026-09-16T08:00:00Z',
    evidence: [evidence('ev-1')],
    records,
    ...extra,
  };
}

/** Freezes a value and everything inside it. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const member of Object.values(value)) deepFreeze(member);
    Object.freeze(value);
  }
  return value;
}
