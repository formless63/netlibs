import { describe, expect, it } from 'bun:test';
import fc from 'fast-check';

import {
  ResaleEconomicsError,
  allocate,
  breakEvenPrice,
  calculateFees,
  compareSales,
  costBasisForUnits,
  estimateSale,
  estimateScenarios,
  landedCost,
  priceSensitivity,
  quantitySensitivity,
  reconcileSale,
  targetPrice,
  type FeeRule,
  type SaleInput
} from '../src/index.ts';

const USD = { code: 'USD', exponent: 2 };
const cents = (value: string): bigint => BigInt(value.replace('.', ''));
const money = (value: bigint): string => {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(3, '0');
  return `${negative ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
};

describe('targetPrice finds the true lowest price', () => {
  it('matches a brute-force search, including non-monotonic fee combinations (property)', () => {
    const amount = (max: number) => fc.integer({ min: 0, max }).map((value) => money(BigInt(value)));
    const rule = fc.record(
      {
        percent: fc.integer({ min: 0, max: 10_000 }).map((value) => (value / 100).toFixed(2)),
        fixed: amount(300),
        per: fc.constantFrom('order', 'unit' as const),
        rounding: fc.constantFrom('half-up', 'half-even', 'half-down', 'up', 'down', 'ceiling', 'floor' as const),
        minimum: amount(800),
        maximum: amount(3000),
        basis: fc.subarray(['items', 'shipping', 'tax'] as const, { minLength: 1 })
      },
      { requiredKeys: ['percent', 'fixed', 'per', 'rounding', 'basis'] }
    );
    const LIMIT = 1200;
    fc.assert(
      fc.property(
        fc.array(rule, { maxLength: 3 }),
        fc.record({
          quantity: fc.integer({ min: 1, max: 3 }),
          orders: fc.integer({ min: 1, max: 2 }),
          bundle: fc.boolean(),
          discount: amount(300),
          buyerShipping: amount(500),
          costBasis: fc.integer({ min: -500, max: 3000 }).map((value) => money(BigInt(value))),
          tax: fc.oneof(
            fc.constant(undefined),
            fc.record({ percent: fc.integer({ min: 0, max: 2500 }).map((v) => (v / 100).toFixed(2)), basis: fc.constant(['items', 'shipping'] as ('items' | 'shipping')[]), remittedBy: fc.constant('marketplace' as const) })
          ),
          rounding: fc.constantFrom('half-up', 'half-even', 'down' as const)
        }),
        fc.oneof(fc.record({ kind: fc.constant('profit' as const), pick: fc.nat() }), fc.record({ kind: fc.constant('margin' as const), pick: fc.integer({ min: -50, max: 60 }) })),
        (rules, plan, goal) => {
          const priceKey = plan.bundle ? 'bundlePrice' : 'unitPrice';
          const fees = rules.map((r, index) => ({ id: `r${index}`, category: 'marketplace' as const, ...r })).filter((r) => r.minimum === undefined || r.maximum === undefined || cents(r.minimum) <= cents(r.maximum));
          const input: SaleInput = {
            currency: USD,
            rounding: plan.rounding,
            quantity: plan.quantity,
            orders: plan.orders,
            discount: plan.discount,
            buyerShipping: plan.buyerShipping,
            costBasis: plan.costBasis,
            fees,
            ...(plan.tax === undefined ? {} : { tax: plan.tax })
          };
          const results: { profit: bigint; gross: bigint }[] = [];
          for (let price = 0; price <= LIMIT; price += 1) {
            const estimate = estimateSale({ ...input, [priceKey]: money(BigInt(price)) });
            results.push(estimate.status === 'invalid' ? { profit: -(10n ** 30n), gross: 0n } : { profit: cents(estimate.profit!), gross: cents(estimate.revenue.gross!) });
          }
          let target: Parameters<typeof targetPrice>[1];
          let ok: (row: { profit: bigint; gross: bigint }) => boolean;
          if (goal.kind === 'profit') {
            const chosen = results[goal.pick % results.length]!.profit;
            target = { profit: money(chosen < -(10n ** 20n) ? 0n : chosen) };
            const t = cents(target.profit);
            ok = (row) => row.profit >= t;
          } else {
            target = { marginPercent: String(goal.pick) };
            ok = (row) => row.gross > 0n && row.profit * 100n >= BigInt(goal.pick) * row.gross;
          }
          const lowest = results.findIndex(ok);
          const solved = targetPrice({ ...input, [priceKey]: 'ignored' } as SaleInput, target);
          if (solved.status === 'invalid') throw new Error(JSON.stringify(solved.issues));
          if (lowest !== -1) {
            expect(solved.price).toBe(money(BigInt(lowest)));
            expect(solved.reachable).toBe(true);
          } else if (solved.price !== null) {
            expect(cents(solved.price) > BigInt(LIMIT)).toBe(true);
          }
        }
      ),
      { numRuns: 80 }
    );
  }, 60_000);

  it('returns the lowest of several prices that break even (rounding dips)', () => {
    const fees: FeeRule[] = [
      { id: 'final-value', category: 'marketplace', percent: '13.25', basis: ['items', 'shipping', 'tax'], fixed: '0.40' },
      { id: 'processing', category: 'payment', percent: '2.9', basis: ['items', 'shipping', 'tax'], fixed: '0.30' }
    ];
    const input: SaleInput = {
      currency: USD,
      rounding: 'half-even',
      buyerShipping: '5.99',
      tax: { percent: '8', basis: ['items', 'shipping'], remittedBy: 'marketplace' },
      shippingCost: '7.85',
      packaging: '0.65',
      fees,
      unitCost: '18.35'
    };
    const solved = breakEvenPrice(input);
    expect(solved.status !== 'invalid' && solved.price).toBe('27.37');
    const profit = (price: string) => {
      const estimate = estimateSale({ ...input, unitPrice: price });
      return estimate.status === 'invalid' ? null : estimate.profit;
    };
    // 27.38 dips below zero again; 27.36 does not reach it.
    expect([profit('27.36'), profit('27.37'), profit('27.38'), profit('27.39')]).toEqual(['-0.01', '0.00', '-0.01', '0.00']);
  });

  it('handles percentages past 100 % with fee bounds', () => {
    const input: SaleInput = {
      currency: USD,
      rounding: 'half-up',
      costBasis: '0.00',
      fees: [
        { id: 'a', category: 'marketplace', percent: '100', basis: ['items'], minimum: '5.00', maximum: '6.00' },
        { id: 'b', category: 'payment', percent: '100', basis: ['items'], minimum: '0.00', maximum: '20.00' }
      ]
    };
    // Profit is -5.00 at 0.00, falls below that from 5.01 (both fees grow with the price)
    // and only climbs back once both are capped: -5.00 at 21.00, -4.99 at 21.01.
    expect(targetPrice(input, { profit: '-5.00' })).toMatchObject({ price: '0.00', reachable: true });
    expect(targetPrice(input, { profit: '-4.99' })).toMatchObject({ price: '21.01', reachable: true });
    expect(estimateSale({ ...input, unitPrice: '21.00' })).toMatchObject({ profit: '-5.00' });
  });

  it('starts where the discount no longer exceeds the price, and ignores a malformed own price', () => {
    const solved = targetPrice({ currency: USD, rounding: 'half-up', unitPrice: 'abc', discount: '10.00', costBasis: '0.00' }, { profit: '-100.00' });
    expect(solved).toMatchObject({ status: 'complete', price: '10.00', reachable: true, estimate: { status: 'complete', revenue: { items: '0.00' } } });
  });

  it('does not claim an ROI target on a zero or negative cost basis, or a price past the ceiling', () => {
    const roi = targetPrice({ currency: USD, rounding: 'half-up', costBasis: '0.00' }, { roiPercent: '50' });
    expect(roi).toMatchObject({ status: 'complete', price: null, reachable: null, reason: { path: 'target.roiPercent', code: 'out_of_range' } });
    const huge = targetPrice({ currency: USD, rounding: 'half-up', costBasis: '0.00' }, { profit: `1${'0'.repeat(40)}` });
    expect(huge).toMatchObject({ price: null, reachable: null, reason: { code: 'out_of_range' } });
    const none = targetPrice({ currency: USD, rounding: 'half-up', costBasis: '1.00' }, { marginPercent: '100' });
    expect(none).toMatchObject({ price: null, reachable: false });
  });
});

describe('unknown stays unknown', () => {
  it('treats an unknown fee bound as unknown, not as no bound', () => {
    const amounts = { currency: USD, rounding: 'half-up' as const, items: '1.00' };
    for (const bound of ['minimum', 'maximum'] as const) {
      const result = calculateFees([{ id: 'f', category: 'marketplace', percent: '10', basis: ['items'], [bound]: null }], amounts);
      expect(result).toMatchObject({ status: 'incomplete', missing: [`fees[0].${bound}`], total: null });
    }
  });

  it('treats unknown returned units as unknown', () => {
    const result = reconcileSale({
      currency: USD,
      rounding: 'half-up',
      quantity: 3,
      itemRevenue: '30.00',
      costBasis: '10.00',
      refunds: [{ id: 'r', items: '10.00', unitsReturned: null, restocked: true }]
    });
    expect(result).toMatchObject({
      status: 'incomplete',
      missing: ['refunds[0].unitsReturned'],
      units: { sold: '3', returned: null, restocked: null, notRestocked: null },
      costBasis: { sold: '10.00', returnedToInventory: null, net: null },
      profit: null
    });
    const writtenOff = reconcileSale({ currency: USD, rounding: 'half-up', quantity: 3, itemRevenue: '30.00', costBasis: '10.00', refunds: [{ id: 'r', unitsReturned: null, restocked: false }] });
    expect(writtenOff).toMatchObject({ status: 'incomplete', units: { returned: null, restocked: '0' }, profit: '20.00' });
  });

  it('reports an incomplete estimate in the variance', () => {
    const estimate = estimateSale({ currency: USD, rounding: 'half-up', unitPrice: null, costBasis: '1.00' });
    const result = reconcileSale({ currency: USD, rounding: 'half-up', quantity: 1, itemRevenue: '10.00', costBasis: '1.00', estimate });
    expect(result).toMatchObject({ status: 'incomplete', missing: ['estimate.revenue.gross', 'estimate.profit'], variance: { revenue: null, profit: null, costBasis: '0.00' } });
  });

  it('compares with an estimate in another exponent at the finer scale', () => {
    const estimate = estimateSale({ currency: { code: 'USD', exponent: 3 }, rounding: 'half-up', unitPrice: '10.001', costBasis: '1.000' });
    const result = reconcileSale({ currency: USD, rounding: 'half-up', quantity: 1, itemRevenue: '10.00', costBasis: '1.00', estimate });
    expect(result).toMatchObject({ status: 'complete', variance: { scale: 3, revenue: '-0.001', profit: '-0.001' } });
  });

  it('derives an unknown extended cost from a known unit cost', () => {
    const result = landedCost({ currency: USD, rounding: 'half-up', basis: 'quantity', lines: [{ id: 'a', quantity: 2, unitCost: '1.00', extendedCost: null }] });
    expect(result).toMatchObject({ status: 'complete', missing: [], lines: [{ landedCost: '2.00' }] });
  });
});

describe('scenarios keep overrides honest', () => {
  const base: SaleInput = { currency: USD, rounding: 'half-up', unitPrice: '10.05', costBasis: '1.00' };
  it('uses a scenario rounding override and refuses another currency', () => {
    const [down, up, foreign] = estimateScenarios(base, [
      { name: 'down', rounding: 'down', priceChangePercent: '-50' },
      { name: 'up', rounding: 'up', priceChangePercent: '-50' },
      { name: 'foreign', currency: { code: 'EUR', exponent: 2 } }
    ]);
    expect(down!.estimate.status !== 'invalid' && down!.estimate.price.amount).toBe('5.02');
    expect(up!.estimate.status !== 'invalid' && up!.estimate.price.amount).toBe('5.03');
    expect(foreign!.estimate).toMatchObject({ status: 'invalid', issues: [{ path: 'currency', code: 'currency_mismatch' }] });
  });

  it('reports ROI on total cost next to ROI on cost basis', () => {
    const estimate = estimateSale({ ...base, unitPrice: '10.00', shippingCost: '1.00', fees: [{ id: 'f', category: 'marketplace', fixed: '1.00' }] });
    expect(estimate).toMatchObject({ profit: '7.00', roiPercent: '700.00', roiOnTotalCostPercent: '233.33' });
  });
});

describe('malformed input never throws', () => {
  const hostile: unknown[] = [null, undefined, 0, -1, 1.5, Number.NaN, '', 'x', '1e3', '-1', true, [], [null], [{}], {}, { length: 2 }];

  /** Every top-level and one-level-nested field of `valid`, replaced by every hostile value. */
  function variants(valid: Record<string, unknown>): unknown[] {
    const out: unknown[] = [...hostile];
    for (const key of Object.keys(valid)) {
      for (const value of hostile) out.push({ ...valid, [key]: value });
      const inner = valid[key];
      const nested = Array.isArray(inner) ? inner[0] : inner;
      if (typeof nested === 'object' && nested !== null) {
        for (const innerKey of Object.keys(nested)) {
          for (const value of hostile) {
            const changed = { ...nested, [innerKey]: value };
            out.push({ ...valid, [key]: Array.isArray(inner) ? [changed, ...inner.slice(1)] : changed });
          }
        }
      }
    }
    return out;
  }
  const fees: FeeRule[] = [{ id: 'f', category: 'marketplace', percent: '10', basis: ['items', 'tax'], fixed: '0.30', minimum: '0.50', maximum: '9.00', per: 'unit' }];
  const sale = {
    currency: USD,
    rounding: 'half-up',
    unitPrice: '10.00',
    quantity: 2,
    orders: 2,
    discount: '1.00',
    buyerShipping: '2.00',
    tax: { percent: '8', basis: ['items'], remittedBy: 'seller' },
    shippingCost: '1.00',
    otherCosts: [{ id: 'o', amount: '0.10' }],
    fees,
    unitCost: '3.00',
    expectedReturns: { percentOfOrders: '5', costPerReturn: '4.00' }
  };
  const status = (result: unknown) => {
    expect(typeof (result as { status?: unknown }).status).toBe('string');
  };

  it('estimates, solves, tabulates and compares', () => {
    for (const input of variants(sale)) {
      status(estimateSale(input as SaleInput));
      status(breakEvenPrice(input as SaleInput));
      status(targetPrice(input as SaleInput, { marginPercent: '20' }));
      status(priceSensitivity(input as SaleInput, { from: '1.00', to: '2.00', step: '0.50' }));
      status(quantitySensitivity(input as SaleInput, { quantities: [1, 2], vary: 'orders' }));
      status(compareSales([{ name: 'a', input: input as SaleInput }]));
      for (const row of estimateScenarios(input as SaleInput, [{ name: 's', priceChangePercent: '-10' }])) status(row.estimate);
    }
    for (const value of hostile) {
      status(targetPrice(sale as SaleInput, value as never));
      status(priceSensitivity(sale as SaleInput, value as never));
      status(quantitySensitivity(sale as SaleInput, value as never));
      status(quantitySensitivity(sale as SaleInput, { quantities: value as never, vary: 'orders' }));
      status(compareSales(value as never));
      status(compareSales([value as never]));
      expect(Array.isArray(estimateScenarios(sale as SaleInput, value as never))).toBe(true);
      expect(Array.isArray(estimateScenarios(sale as SaleInput, [value as never]))).toBe(true);
    }
  });

  it('calculates fees', () => {
    for (const rules of variants({ rules: fees }).map((variant) => (variant as { rules?: unknown } | null)?.rules)) {
      status(calculateFees(rules as never, { currency: USD, rounding: 'half-up', items: '10.00', shipping: '1.00', tax: '0.80', units: 2 }));
    }
    for (const amounts of variants({ currency: USD, rounding: 'half-up', items: '10.00', shipping: '1.00', tax: '0.80', units: 2 })) {
      status(calculateFees(fees, amounts as never));
    }
  });

  it('prices acquisitions', () => {
    const lot = {
      currency: USD,
      rounding: 'half-up',
      basis: 'weight',
      allocationScale: 4,
      lines: [
        { id: 'a', quantity: 2, unitCost: '1.00', extendedCost: '2.00', value: '5.00', weight: '1.5', explicitWeight: '1' },
        { id: 'b', quantity: 1, value: '1.00', weight: '2', explicitWeight: '2' }
      ],
      costs: [{ id: 'c', kind: 'freight', amount: '3.00', capitalized: true, lineId: 'a', basis: 'value', currency: 'USD' }]
    };
    for (const input of variants(lot)) status(landedCost(input as never));
  });

  it('reconciles sales', () => {
    const actual = {
      currency: USD,
      rounding: 'half-up',
      quantity: 2,
      itemRevenue: '20.00',
      buyerShipping: '2.00',
      tax: { amount: '1.60', remittedBy: 'marketplace' },
      fees: [{ id: 'f', category: 'marketplace', amount: '2.00' }],
      otherCosts: [{ id: 'o', amount: '0.10' }],
      costBasis: '6.00',
      refunds: [{ id: 'r', items: '10.00', shipping: '1.00', tax: '0.80', feeCredit: '1.00', returnShipping: '3.00', unitsReturned: 1, restocked: true }],
      estimate: estimateSale(sale as SaleInput)
    };
    for (const input of variants(actual)) status(reconcileSale(input as never));
    const estimate = actual.estimate as unknown as Record<string, unknown>;
    for (const value of variants(estimate)) status(reconcileSale({ ...actual, estimate: value } as never));
  });

  it('throws only ResaleEconomicsError from the helpers', () => {
    const only = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        expect(error).toBeInstanceOf(ResaleEconomicsError);
      }
    };
    for (const value of hostile) {
      only(() => allocate(value as never, ['1'], { scale: 2 }));
      only(() => allocate('1.00', value as never, { scale: 2 }));
      only(() => allocate('1.00', [value as never], { scale: 2 }));
      only(() => allocate('1.00', ['1'], value as never));
      only(() => costBasisForUnits(value as never, 2, 1, { scale: 2, rounding: 'half-up' }));
      only(() => costBasisForUnits('1.00', value as never, 1, { scale: 2, rounding: 'half-up' }));
      only(() => costBasisForUnits('1.00', 2, value as never, { scale: 2, rounding: 'half-up' }));
      only(() => costBasisForUnits('1.00', 2, 1, value as never));
      only(() => costBasisForUnits('1.00', 2, 1, { scale: 2, rounding: 'half-up', consumed: value as never }));
    }
  });
});

describe('limits and conflicts', () => {
  const sale: SaleInput = { currency: USD, rounding: 'half-up', unitPrice: '10.00', costBasis: '1.00' };
  const rule = (id: string): FeeRule => ({ id, category: 'marketplace', percent: '1', basis: ['items'] });

  it('takes at most 100 fee rules', () => {
    const fees = Array.from({ length: 101 }, (_, index) => rule(`r${index}`));
    const result = estimateSale({ ...sale, fees });
    expect(result.status === 'invalid' && result.issues).toEqual([{ path: 'fees', code: 'too_many_rows', message: 'at most 100 fee rules' }]);
    expect(estimateSale({ ...sale, fees: fees.slice(0, 100) }).status).toBe('complete');
  });

  it('rejects a target that names more than one goal', () => {
    const result = targetPrice(sale, { profit: '1.00', roiPercent: '5' } as never);
    expect(result.status === 'invalid' && result.issues.map((issue) => issue.code)).toEqual(['conflict']);
  });

  it('reports a price it cannot certify as not_certified', () => {
    const fees: FeeRule[] = [{ id: 'f', category: 'marketplace', percent: '99.999999', basis: ['items'] }];
    const result = targetPrice({ ...sale, fees }, { profit: '0' });
    expect(result.status !== 'invalid' && result.reachable).toBeNull();
    expect(result.status !== 'invalid' && result.reason?.code).toBe('not_certified');
  });

  it('names hostile values by type in messages, without calling into them', () => {
    const hostile = {
      toString: () => {
        throw new Error('boom');
      }
    };
    const lot = landedCost({
      currency: USD,
      rounding: 'half-even',
      basis: 'quantity',
      lines: [{ id: 'a', quantity: 1, extendedCost: '1.00' }],
      costs: [{ id: 'c', kind: 'freight', amount: '1.00', capitalized: true, lineId: hostile }]
    } as never);
    expect(lot.status === 'invalid' && lot.issues.some((issue) => issue.message === 'no line "object"')).toBe(true);
    const actual = reconcileSale({
      currency: USD,
      rounding: 'half-even',
      quantity: 1,
      itemRevenue: '10.00',
      costBasis: '1.00',
      estimate: { ...estimateSale(sale), currency: hostile }
    } as never);
    expect(actual.status === 'invalid' && actual.issues.some((issue) => issue.message.startsWith('estimate is in object'))).toBe(true);
    expect(compareSales([{ name: hostile, input: sale }] as never).status).toBe('invalid');
  });
});
