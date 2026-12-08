import { describe, expect, it } from 'bun:test';

import {
  comparableSchema,
  createManualComparable,
  dedupeComparables,
  filterComparables,
  MarketResearchError,
  normalizeComparablePrice,
  summarizeComparables,
  type Comparable,
  type ComparableInput,
} from '../src/index.ts';
import { deepFreeze } from './fixtures.ts';

let counter = 0;
function c(input: Partial<ComparableInput> & { price: string | null }): Comparable {
  counter += 1;
  return comparableSchema.parse({
    id: `c-${counter}`,
    kind: 'sold',
    market: 'Market A',
    priceCertainty: input.price === null ? 'unknown' : 'exact',
    currency: 'USD',
    lotSize: 1,
    observedAt: `2026-09-${String((counter % 28) + 1).padStart(2, '0')}`,
    ...input,
  });
}

describe('manual comparables', () => {
  const base = { kind: 'sold' as const, market: 'Example Auctions', price: '45.99', currency: 'usd' };

  it('requires an explicit price rather than reading a blank as zero', () => {
    expect(createManualComparable({ ...base, price: '' }).status).toBe('invalid');
    expect(createManualComparable({ ...base, price: '0' }).status).toBe('valid');
    const unknown = createManualComparable({ ...base, price: ' ', priceUnknown: true, saleType: 'best_offer' });
    expect(unknown.status === 'valid' && unknown.comparable).toMatchObject({ price: null, priceCertainty: 'unknown' });
    expect(createManualComparable({ ...base, priceUnknown: true }).status).toBe('invalid');
  });

  it('treats an untouched row as empty and validates what was typed', () => {
    expect(createManualComparable({ ...base, market: '', price: '' }).status).toBe('empty');
    for (const field of ['condition', 'variant', 'observedAt', 'soldAt', 'url', 'notes', 'shipping', 'lotSize'] as const) {
      expect(createManualComparable({ ...base, market: '', price: '', [field]: '2026-01-01' }).status).toBe('invalid');
    }
    for (const price of ['-1', '$45', '1,000.00', 'oops', '4.5e1']) {
      expect(createManualComparable({ ...base, price }).status).toBe('invalid');
    }
    expect(createManualComparable({ ...base, shipping: 'oops' }).status).toBe('invalid');
    expect(createManualComparable({ ...base, lotSize: '2.5' }).status).toBe('invalid');
    expect(createManualComparable({ ...base, url: 'javascript:alert(1)' }).status).toBe('invalid');
  });

  it('normalizes shipping, currency, lot size and a stable id', () => {
    const made = createManualComparable({ ...base, shipping: '0', lotSize: '3', notes: ' boxed ' });
    expect(made.status === 'valid' && made.comparable).toMatchObject({
      currency: 'USD',
      shipping: { status: 'free', amount: null },
      lotSize: 3,
      notes: 'boxed',
    });
    const again = createManualComparable({ ...base, shipping: '0', lotSize: 3, notes: 'boxed' });
    expect(made.status === 'valid' && again.status === 'valid' && made.comparable.id === again.comparable.id).toBe(true);
    const blankShipping = createManualComparable(base);
    expect(blankShipping.status === 'valid' && blankShipping.comparable.shipping.status).toBe('unknown');
    const charged = createManualComparable({ ...base, shipping: '8.50' });
    expect(charged.status === 'valid' && charged.comparable.shipping).toEqual({ status: 'charged', amount: '8.50' });
  });
});

describe('normalizing prices', () => {
  it('derives per-unit prices only from an explicit lot size', () => {
    expect(normalizeComparablePrice(c({ price: '30.00', lotSize: 3 }))).toEqual({ ok: true, amount: '10.00', exact: true });
    expect(normalizeComparablePrice(c({ price: '10.00', lotSize: 3 }))).toEqual({ ok: true, amount: '3.33333333', exact: false });
    expect(normalizeComparablePrice(c({ price: '1', lotSize: 1_000_000 }))).toEqual({ ok: true, amount: '0.000001', exact: true });
    expect(normalizeComparablePrice(c({ price: '0.01', lotSize: 999_999 }))).toEqual({ ok: true, amount: '0.00000001', exact: false });
    expect(normalizeComparablePrice(c({ price: '30.00', lotSize: null }))).toEqual({ ok: false, reason: 'lot_size_unknown' });
    expect(normalizeComparablePrice(c({ price: '30.00', lotSize: null }), { basis: 'listing' })).toEqual({
      ok: true,
      amount: '30.00',
      exact: true,
    });
  });

  it('adds shipping only when it is known', () => {
    const charged = c({ price: '30.00', lotSize: 2, shipping: { status: 'charged', amount: '5.5' } });
    expect(normalizeComparablePrice(charged, { price: 'delivered' })).toEqual({ ok: true, amount: '17.75', exact: true });
    expect(normalizeComparablePrice(c({ price: '30.00', shipping: { status: 'included' } }), { price: 'delivered' })).toMatchObject({
      amount: '30.00',
    });
    expect(normalizeComparablePrice(c({ price: '30.00' }), { price: 'delivered' })).toEqual({ ok: false, reason: 'shipping_unknown' });
    expect(normalizeComparablePrice(c({ price: null }))).toEqual({ ok: false, reason: 'price_unknown' });
  });
});

describe('filtering and duplicates', () => {
  it('drops researcher-excluded comparables unless asked, and filters by attribute and date', () => {
    const list = [
      c({ price: '10.00', included: false, exclusionReason: 'Wrong model' }),
      c({ price: '11.00', market: 'market a', condition: 'Used', match: { quality: 'exact' } }),
      c({ price: '12.00', kind: 'asking', observedAt: null }),
      c({ price: '13.00', currency: 'EUR', soldAt: '2026-01-02', match: { quality: 'weak' } }),
    ];
    expect(filterComparables(list).excluded).toEqual([{ id: list[0]!.id, reason: 'researcher_excluded' }]);
    expect(filterComparables(list, { includeExcluded: true }).kept).toHaveLength(4);
    expect(filterComparables(list, { markets: ['MARKET A'], conditions: ['used'] }).kept.map((x) => x.id)).toEqual([list[1]!.id]);
    expect(filterComparables(list, { minMatchQuality: 'close' }).kept.map((x) => x.id)).toEqual([list[1]!.id]);
    const dated = filterComparables(list, { from: '2026-06-01' });
    expect(dated.excluded.map((x) => x.reason)).toEqual(['researcher_excluded', 'date_unknown', 'filtered']);
  });

  it('treats a date-only upper bound as the whole day and refuses malformed bounds', () => {
    const late = c({ price: '10.00', soldAt: '2026-03-04T23:30:00-00:00' });
    const next = c({ price: '10.00', soldAt: '2026-03-05T00:00:00Z' });
    const early = c({ price: '10.00', soldAt: '2026-03-04' });
    expect(filterComparables([late, next, early], { from: '2026-03-04', to: '2026-03-04' }).kept.map((x) => x.id)).toEqual([
      late.id,
      early.id,
    ]);
    expect(filterComparables([late], { to: '2026-03-04T23:00:00Z' }).kept).toEqual([]);
    for (const bad of ['not-a-date', '2026-13-01', '03/04/2026', '2026-03-04T10:00:00']) {
      expect(() => filterComparables([late], { from: bad })).toThrow(MarketResearchError);
      expect(() => summarizeComparables([late], { filter: { to: bad } })).toThrow(MarketResearchError);
    }
  });

  it('finds the same observation under different ids', () => {
    const url = { url: 'https://market.example.net/listings/9#photos', soldAt: '2026-09-01' };
    const a = c({ price: '10.00', ...url });
    const b = c({ price: '10.00', ...url, url: 'https://market.example.net/listings/9/' });
    const d = c({ price: '10.0', observedAt: '2026-09-02', lotSize: 1 });
    const e = c({ price: '10.00', observedAt: '2026-09-02', lotSize: 1 });
    const f = c({ price: '10.00', observedAt: '2026-09-02', lotSize: 2 });
    expect(dedupeComparables(deepFreeze([a, b, d, e, f])).duplicates).toEqual([
      { id: b.id, duplicateOf: a.id },
      { id: e.id, duplicateOf: d.id },
    ]);
  });
});

describe('summaries', () => {
  it('calculates exact medians without mixing currencies or kinds', () => {
    const summary = summarizeComparables(
      [
        c({ price: '10.00' }),
        c({ price: '30.00' }),
        c({ price: '20.00', currency: 'EUR' }),
        c({ price: '90.00', market: 'Market B' }),
        c({ price: '50.00', kind: 'asking' }),
        c({ price: '99.00', kind: 'retail', market: 'Retail' }),
      ],
      { groupBy: ['market'] },
    );
    expect(summary.groups.map((group) => [group.kind, group.currency, group.dimensions.market, group.count, group.median])).toEqual([
      ['sold', 'EUR', 'Market A', 1, '20.00'],
      ['sold', 'USD', 'Market A', 2, '20.00'],
      ['sold', 'USD', 'Market B', 1, '90.00'],
      ['asking', 'USD', 'Market A', 1, '50.00'],
      ['retail', 'USD', 'Retail', 1, '99.00'],
    ]);
  });

  it('reports range, odd and even medians, and sample-size warnings', () => {
    const odd = summarizeComparables(['5', '1.25', '3.10'].map((price) => c({ price })));
    expect(odd.groups[0]).toMatchObject({ count: 3, median: '3.10', min: '1.25', max: '5', warnings: ['small_sample'] });
    const even = summarizeComparables(['10.01', '10.02'].map((price) => c({ price })));
    expect(even.groups[0]!.median).toBe('10.015');
    const single = summarizeComparables([c({ price: '7.00' })]);
    expect(single.groups[0]!.warnings).toEqual(['single_observation', 'small_sample']);
    const enough = summarizeComparables(['1', '2', '3', '4', '5'].map((price) => c({ price })), { minSampleSize: 5 });
    expect(enough.groups[0]!.warnings).toEqual([]);
  });

  it('counts unknown prices without pricing them', () => {
    const summary = summarizeComparables([c({ price: null, saleType: 'best_offer' }), c({ price: null }), c({ price: '40.00' })]);
    expect(summary.groups[0]).toMatchObject({ count: 1, unknownPriceCount: 2, median: '40.00', min: '40.00', max: '40.00' });
    const onlyUnknown = summarizeComparables([c({ price: null })]);
    expect(onlyUnknown.groups[0]).toMatchObject({ count: 0, unknownPriceCount: 1, median: null, warnings: ['no_priced_observations'] });
  });

  it('handles lots per unit or per listing', () => {
    const list = [c({ price: '30.00', lotSize: 3 }), c({ price: '10.00', lotSize: 1 }), c({ price: '25.00', lotSize: null })];
    const unit = summarizeComparables(list);
    expect(unit.groups[0]).toMatchObject({ count: 2, median: '10.00' });
    expect(unit.excluded).toEqual([{ id: list[2]!.id, reason: 'lot_size_unknown' }]);
    const listing = summarizeComparables(list, { basis: 'listing' });
    expect(listing.groups[0]).toMatchObject({ count: 3, median: '25.00' });
    expect(listing.groups[0]!.warnings).toContain('mixed_lot_sizes');
    const unstated = summarizeComparables([c({ price: '1', lotSize: null }), c({ price: '2', lotSize: null })], { basis: 'listing' });
    expect(unstated.groups[0]!.warnings).toEqual(['small_sample', 'lot_sizes_unknown']);
    const known = summarizeComparables([c({ price: '1', lotSize: 2 }), c({ price: '2', lotSize: 2 })], { basis: 'listing' });
    expect(known.groups[0]!.warnings).toEqual(['small_sample']);
    const rounded = summarizeComparables([c({ price: '10.00', lotSize: 3 })]);
    expect(rounded.groups[0]!.warnings).toContain('rounded_unit_prices');
  });

  it('stays exact for large amounts', () => {
    const summary = summarizeComparables([
      c({ price: '9007199254740993.01' }),
      c({ price: '9007199254740993.02' }),
      c({ price: '123456789012345678901234567890.00' }),
      c({ price: '0.01' }),
    ]);
    expect(summary.groups[0]).toMatchObject({
      median: '9007199254740993.015',
      min: '0.01',
      max: '123456789012345678901234567890.00',
    });
  });

  it('groups by further dimensions and flags approximate and aggregate observations', () => {
    const summary = summarizeComparables(
      [
        c({ price: '10.00', condition: 'used', priceCertainty: 'approximate' }),
        c({ price: '20.00', condition: 'new', sampleSize: 12, sampleWindow: 'last 90 days' }),
        c({ price: '30.00', condition: null }),
      ],
      { groupBy: ['condition', 'condition'] },
    );
    expect(summary.groups.map((group) => [group.dimensions.condition, group.warnings])).toEqual([
      ['new', ['aggregate_observations', 'single_observation', 'small_sample']],
      ['used', ['single_observation', 'small_sample', 'approximate_prices']],
      [null, ['single_observation', 'small_sample']],
    ]);
    expect(summary.groups[0]!.observations).toBe(12);
  });

  it('removes duplicates before counting and does not modify its input', () => {
    const a = c({ price: '10.00', url: 'https://market.example.net/listings/1' });
    const b = c({ price: '10.00', url: 'https://market.example.net/listings/1' });
    const list = deepFreeze([a, b]);
    const summary = summarizeComparables(list);
    expect(summary.groups[0]!.count).toBe(1);
    expect(summary.duplicates).toEqual([{ id: b.id, duplicateOf: a.id }]);
    expect(summarizeComparables(list, { dedupe: false }).groups[0]!.count).toBe(2);
  });
});
