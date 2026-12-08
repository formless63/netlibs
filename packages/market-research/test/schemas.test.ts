import { describe, expect, it } from 'bun:test';

import {
  comparableJsonSchema,
  comparableSchema,
  marketEstimateSchema,
  observedFactSchema,
  previewResult,
  researchClaimSchema,
  researchPacketJsonSchema,
  researchResultJsonSchema,
  researchResultRecordSchema,
  researchResultSchema,
  type ResearchPacket,
} from '../src/index.ts';
import { clockRecord, lampRecord, packet, result, soldComparable } from './fixtures.ts';
import { validateJsonSchema } from './json-schema-subset.ts';

function fullResult(p: ResearchPacket) {
  return result(p, [
    lampRecord(p, {
      summary: 'Sells steadily in good condition.',
      confidence: 0.7,
      estimates: [{ id: 'est-1', kind: 'market_value', currency: 'USD', low: '35.00', mid: '45.00', high: '60.00', comparableIds: ['sold-1'] }],
      demand: { level: 'moderate', rationale: 'Several sales a month', evidenceIds: ['ev-1'] },
      liquidity: { level: 'high', daysToSell: { low: 3, high: 20 } },
      risks: [{ description: 'Shades are often replaced', severity: 'medium' }],
      unresolved: [{ question: 'Is the shade original?' }],
      issues: [{ code: 'limited_sales', message: 'Only one sale found' }],
    }),
    clockRecord(p),
  ], {
    producedBy: { kind: 'agent', label: 'research agent' },
    evidence: [
      {
        id: 'ev-1',
        kind: 'web_page',
        title: 'Sold listing',
        url: 'https://market.example.net/listings/1',
        retrievedAt: '2026-09-16',
        access: 'login_required',
        retention: { policy: 'excerpt', until: '2027-09-16' },
        usage: { restriction: 'no_redistribution', license: 'Site terms' },
        contentSha256: 'a'.repeat(64),
      },
    ],
  });
}

describe('result schema', () => {
  it('round-trips a full result through JSON with defaults filled in', () => {
    const p = packet();
    const full = fullResult(p);
    const parsed = researchResultSchema.parse(JSON.parse(JSON.stringify(full)));
    expect(researchResultSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(parsed.records[1]).toMatchObject({ facts: [], comparables: [], demand: null, confidence: null });
    expect(parsed.records[0]!.comparables[0]!.shipping).toEqual({ status: 'unknown', amount: null });
    expect(previewResult(p, full).status).toBe('partial');
  });

  it('keeps comparable kinds and price certainty honest', () => {
    const ok = (value: unknown) => comparableSchema.safeParse(value).success;
    expect(ok(soldComparable('a', '45.00'))).toBe(true);
    expect(ok(soldComparable('a', null))).toBe(true);
    expect(ok(soldComparable('a', null, { priceCertainty: 'exact' }))).toBe(false);
    expect(ok(soldComparable('a', '0', { priceCertainty: 'unknown' }))).toBe(false);
    expect(ok(soldComparable('a', '45.00', { kind: 'asking' }))).toBe(false); // an asking price has no sale date
    expect(ok({ ...soldComparable('a', '45.00', { kind: 'asking' }), soldAt: null })).toBe(true);
    expect(ok(soldComparable('a', '45.00', { included: false }))).toBe(false);
    expect(ok(soldComparable('a', '45.00', { shipping: { status: 'charged' } }))).toBe(false);
    expect(ok(soldComparable('a', '45.00', { shipping: { status: 'free', amount: '0' } }))).toBe(false);
    expect(ok(soldComparable('a', '45.00', { currency: 'usd' }))).toBe(false);
    expect(ok(soldComparable('a', '45.00', { lotSize: 0 }))).toBe(false);
    expect(ok(soldComparable('a', '-1.00'))).toBe(false);
    expect(ok(soldComparable('a', '123456789012345678901234567890.123456789012'))).toBe(true);
  });

  it('requires facts to cite evidence and estimates to be ordered', () => {
    expect(observedFactSchema.safeParse({ id: 'f', key: 'k', value: 1, evidenceIds: [] }).success).toBe(false);
    const estimate = { id: 'e', kind: 'market_value', currency: 'USD' };
    expect(marketEstimateSchema.safeParse(estimate).success).toBe(false);
    expect(marketEstimateSchema.safeParse({ ...estimate, low: '10', high: '9.99' }).success).toBe(false);
    expect(marketEstimateSchema.safeParse({ ...estimate, low: '10', mid: '10.0', high: '12' }).success).toBe(true);
    expect(marketEstimateSchema.safeParse({ ...estimate, mid: '10', basis: 'lot' }).success).toBe(false);
  });

  it('publishes JSON Schemas that agents can read', () => {
    const schema = researchResultJsonSchema();
    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.additionalProperties).toBe(false);
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(properties).toSorted()).toEqual(
      ['completedAt', 'evidence', 'format', 'packet', 'producedBy', 'records', 'resultId', 'version'],
    );
    expect(properties.format).toMatchObject({ const: 'market-research.result' });
    const comparable = comparableJsonSchema();
    expect((comparable.required as string[]).toSorted()).toEqual(['currency', 'id', 'kind', 'market', 'price', 'priceCertainty']);
    const price = (comparable.properties as Record<string, { anyOf?: { pattern?: string }[] }>).price!;
    expect(new RegExp(price.anyOf!.find((option) => option.pattern)!.pattern!).test('1234.50')).toBe(true);
    researchResultJsonSchema().title = 'changed';
    expect(researchResultJsonSchema().title).toBeUndefined();
  });

  it('validates fixtures against the published JSON Schemas', () => {
    const p = packet();
    const sample = fullResult(p);
    expect(validateJsonSchema(researchResultJsonSchema(), JSON.parse(JSON.stringify(sample)))).toEqual([]);
    expect(validateJsonSchema(researchResultJsonSchema(), researchResultSchema.parse(sample))).toEqual([]);
    expect(validateJsonSchema(researchPacketJsonSchema(), JSON.parse(JSON.stringify(p)))).toEqual([]);
    const comparable = soldComparable('a', '45.00');
    expect(validateJsonSchema(comparableJsonSchema(), comparable)).toEqual([]);
    // The checker is not a rubber stamp.
    expect(validateJsonSchema(comparableJsonSchema(), { ...comparable, price: 45 })).not.toEqual([]);
    expect(validateJsonSchema(comparableJsonSchema(), { ...comparable, extra: 1 })).not.toEqual([]);
    expect(validateJsonSchema(researchResultJsonSchema(), { ...sample, records: [] })).not.toEqual([]);
  });

  it('gives every parse its own default arrays', () => {
    const claim = { id: 'c', key: 'k', value: 1 };
    const first = researchClaimSchema.parse(claim);
    first.basis.evidenceIds.push('ev-x');
    expect(researchClaimSchema.parse(claim).basis.evidenceIds).toEqual([]);
    const record = researchResultRecordSchema.parse({ taskId: 't', subject: { namespace: 'a', id: 'b' }, status: 'failed' });
    record.risks.push({ description: 'x', severity: 'low', category: null, evidenceIds: [] });
    expect(researchResultRecordSchema.parse({ taskId: 't', subject: { namespace: 'a', id: 'b' }, status: 'failed' }).risks).toEqual([]);
    const c1 = comparableSchema.parse(soldComparable('a', '1'));
    c1.shipping.status = 'free';
    expect(comparableSchema.parse({ ...soldComparable('a', '1'), shipping: undefined }).shipping.status).toBe('unknown');
  });
});
