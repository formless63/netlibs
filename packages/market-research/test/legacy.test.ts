import { describe, expect, it } from 'bun:test';

import { parseResearchPacket, previewResult, upgradeLegacyPacket, upgradeLegacyResult, type ResearchPacket } from '../src/index.ts';

const reference = { entityType: 'source_listing', recordId: 'listing-1' };
const legacyPacket = {
  packetVersion: '1.0',
  promptVersion: '1.0',
  schemaVersion: '1.0',
  packetId: 'packet-0abc123',
  createdAt: '2026-09-16T05:00:00Z',
  records: [
    {
      reference,
      product: { entityType: 'product', recordId: 'product-1' },
      variant: { entityType: 'variant', recordId: 'variant-1' },
      listing: reference,
      sourceFacts: [
        { key: 'product.title', value: 'Enamel teapot', observedAt: '2026-09-16T04:59:00Z', sourceUrl: 'https://shop.example.com/items/1' },
        { key: 'variant.price', value: 42.5, observedAt: '2026-09-16T04:59:00Z', evidenceId: 'snap-1' },
      ],
    },
  ],
};

function legacyResult(overrides: Record<string, unknown> = {}) {
  return {
    resultVersion: '1.0',
    packetVersion: '1.0',
    promptVersion: '1.0',
    schemaVersion: '1.0',
    packetId: 'packet-0abc123',
    resultId: 'result-1',
    completedAt: '2026-09-16T06:00:00Z',
    records: [
      {
        reference,
        status: 'partial',
        claims: [{ field: 'demand', value: 'steady', confidence: 0.5, citationIds: ['citation-1'] }],
        marketEstimates: [
          { estimateType: 'sale_price', amount: 60, low: 45.5, high: 80, currency: 'usd', citationIds: ['citation-1'] },
          { estimateType: 'demand', amount: 3, citationIds: [] },
          { estimateType: 'market_value', amount: 50 },
        ],
        comparables: [
          { comparableId: 'active-1', channel: 'marketplace', evidenceType: 'active_asking', price: 80, shipping: 9.5, currency: 'USD', condition: 'used', observedAt: '2026-09-16T05:00:00Z', url: 'https://research.example.net/active' },
          { comparableId: 'sold-1', channel: 'marketplace', evidenceType: 'completed_sale', price: 65, shipping: 0, currency: 'USD', soldAt: '2026-09-15T00:00:00Z', sampleSize: 3, sampleWindow: 'last 90 days', citationId: 'citation-1' },
          { comparableId: 'retail-1', channel: 'retailer', evidenceType: 'retail_offer', price: 99.99, currency: 'USD', notes: 'manual observation' },
        ],
        risks: [{ description: 'Small market sample', severity: 'medium', citationIds: [] }],
        citations: [{ citationId: 'citation-1', url: 'https://research.example.net/item-1', title: 'Sale record' }],
        diagnostics: [{ path: ['claims', 1], code: 'missing', message: 'Optional claim was not provided' }],
      },
    ],
    ...overrides,
  };
}

function upgradedPacket(): ResearchPacket {
  const upgraded = upgradeLegacyPacket(legacyPacket);
  if (!upgraded.ok) throw new Error(JSON.stringify(upgraded.diagnostics));
  return upgraded.value;
}

describe('upgrading v1 documents', () => {
  it('turns a v1 packet into an intact v2 packet', () => {
    const packet = upgradedPacket();
    expect(parseResearchPacket(packet).ok).toBe(true);
    expect(packet.createdAt).toBe('2026-09-16T05:00:00Z');
    expect(packet.metadata).toEqual({ legacyPacketId: 'packet-0abc123' });
    const task = packet.tasks[0]!;
    expect(task.subject).toEqual({ namespace: 'source_listing', id: 'listing-1' });
    expect(task.title).toBe('Enamel teapot');
    expect(task.related.map((item) => [item.role, item.ref.namespace, item.ref.id])).toEqual([
      ['product', 'product', 'product-1'],
      ['variant', 'variant', 'variant-1'],
      ['listing', 'source_listing', 'listing-1'],
    ]);
    expect(task.knownFacts[1]).toEqual({
      key: 'variant.price',
      value: 42.5,
      observedAt: '2026-09-16T04:59:00Z',
      source: { label: 'Legacy evidence snap-1', url: null },
    });
    expect(upgradedPacket().id).toBe(packet.id);
  });

  it('maps namespaces on request and refuses malformed v1 input', () => {
    const mapped = upgradeLegacyPacket(JSON.stringify(legacyPacket), { namespaceFor: (type) => `shop.${type}` });
    expect(mapped.ok && mapped.value.tasks[0]!.subject.namespace).toBe('shop.source_listing');
    const twoIds = { ...legacyPacket, records: [{ ...legacyPacket.records[0], reference: { entityType: 'x', aId: '1', bId: '2' } }] };
    expect(upgradeLegacyPacket(twoIds).ok).toBe(false);
    expect(upgradeLegacyPacket('{').diagnostics[0]!.code).toBe('invalid_json');
    expect(upgradeLegacyPacket({ ...legacyPacket, packetVersion: '2.0' }).ok).toBe(false);
    const lone = { ...legacyPacket, records: [{ ...legacyPacket.records[0], reference: { entityType: 'product', recordId: '\ud800' } }] };
    expect(upgradeLegacyPacket(lone).ok).toBe(false);
    const loneFact = structuredClone(legacyPacket) as { records: { sourceFacts: { value: unknown }[] }[] };
    loneFact.records[0]!.sourceFacts[0]!.value = { '\udc00': 'x' };
    expect(upgradeLegacyPacket(loneFact).ok).toBe(false);
    const loneResult = legacyResult();
    loneResult.records[0]!.claims[0]!.value = '\ud800';
    expect(upgradeLegacyResult(loneResult, upgradedPacket()).ok).toBe(false);
  });

  it('turns a v1 result into a v2 result that previews cleanly against the upgraded packet', () => {
    const packet = upgradedPacket();
    const upgraded = upgradeLegacyResult(legacyResult(), packet);
    if (!upgraded.ok) throw new Error(JSON.stringify(upgraded.diagnostics));
    expect(upgraded.diagnostics.map((item) => item.code)).toEqual(['estimate_kept_as_claim']);
    const result = upgraded.value;
    const record = result.records[0]!;
    expect(record.status).toBe('partial');
    expect(record.comparables.map((item) => [item.kind, item.price, item.shipping.status, item.lotSize])).toEqual([
      ['asking', '80', 'charged', null],
      ['sold', '65', 'free', null],
      ['retail', '99.99', 'unknown', null],
    ]);
    expect(record.estimates).toEqual([
      expect.objectContaining({ kind: 'expected_sale_price', currency: 'USD', low: '45.5', mid: '60', high: '80' }),
    ]);
    expect(record.claims.map((claim) => [claim.key, claim.value])).toEqual([
      ['demand', 'steady'],
      ['legacy.demand', { mid: 3 }],
      ['legacy.market_value', { mid: 50 }],
    ]);
    expect(result.evidence).toEqual([expect.objectContaining({ id: 'citation-1', retrievedAt: null, kind: 'web_page' })]);
    expect(record.issues).toEqual([{ code: 'missing', message: 'Optional claim was not provided' }]);

    const preview = previewResult(packet, result);
    expect(preview.records[0]!.status).toBe('accepted');
    expect(preview.status).toBe('partial');
  });

  it('refuses a v1 result for another packet', () => {
    const outcome = upgradeLegacyResult(legacyResult({ packetId: 'packet-other' }), upgradedPacket());
    expect(outcome.ok).toBe(false);
    expect(outcome.diagnostics[0]!.code).toBe('packet_mismatch');
  });
});
