import { describe, expect, it } from 'bun:test';
import fc from 'fast-check';

import {
  breakEvenPrice,
  calculateFees,
  compareSales,
  estimateSale,
  estimateScenarios,
  priceSensitivity,
  quantitySensitivity,
  targetPrice,
  type FeeRule,
  type RoundingMode,
  type SaleEstimate,
  type SaleInput
} from '../src/index.ts';

const USD = { code: 'USD', exponent: 2 };
const cents = (value: string): bigint => BigInt(value.replace('.', ''));

const fees: FeeRule[] = [
  { id: 'final-value', category: 'marketplace', percent: '13.25', basis: ['items', 'shipping', 'tax'], fixed: '0.40' },
  { id: 'processing', category: 'payment', percent: '2.9', basis: ['items', 'shipping', 'tax'], fixed: '0.30' }
];
const listing = {
  currency: USD,
  rounding: 'half-even',
  buyerShipping: '5.99',
  tax: { percent: '8', basis: ['items', 'shipping'], remittedBy: 'marketplace' },
  shippingCost: '7.85',
  packaging: '0.65',
  fees,
  unitCost: '12.43'
} satisfies SaleInput;
const sale: SaleInput = { ...listing, unitPrice: '39.99' };

function complete(estimate: SaleEstimate) {
  if (estimate.status === 'invalid') throw new Error(JSON.stringify(estimate.issues));
  return estimate;
}

describe('calculateFees', () => {
  const amounts = { currency: USD, rounding: 'half-up' as RoundingMode, items: '40.00', shipping: '8.00' };

  it('adds a percentage of the chosen basis and a fixed amount', () => {
    const result = calculateFees([{ id: 'fv', category: 'marketplace', percent: '13.25', basis: ['items', 'shipping'], fixed: '0.30' }], amounts);
    expect(result).toEqual({ status: 'complete', missing: [], currency: 'USD', total: '6.66', fees: [{ id: 'fv', category: 'marketplace', amount: '6.66' }] });
  });

  it('rounds the percentage part by the rule or call rounding mode', () => {
    const fee = (rounding: RoundingMode) =>
      calculateFees([{ id: 'f', category: 'other', percent: '2.5', basis: ['items'], rounding }], { ...amounts, items: '1.00' });
    const results = (['half-up', 'half-even', 'half-down', 'up', 'down', 'ceiling', 'floor'] as const).map((mode) => {
      const result = fee(mode);
      return result.status === 'invalid' ? null : result.total;
    });
    expect(results).toEqual(['0.03', '0.02', '0.02', '0.03', '0.02', '0.03', '0.02']);
  });

  it('applies minimums and maximums per application', () => {
    const rule: FeeRule = { id: 'f', category: 'marketplace', percent: '10', basis: ['items'], minimum: '0.50', maximum: '5.00' };
    const total = (items: string) => {
      const result = calculateFees([rule], { ...amounts, items });
      return result.status === 'invalid' ? null : result.total;
    };
    expect([total('1.00'), total('20.00'), total('100.00'), total('0.00')]).toEqual(['0.50', '2.00', '5.00', '0.50']);
  });

  it('charges per-unit rules on each unit share of the basis', () => {
    const perUnit: FeeRule = { id: 'u', category: 'marketplace', percent: '10', basis: ['items'], fixed: '0.05', per: 'unit' };
    const perOrder: FeeRule = { ...perUnit, id: 'o', per: 'order' };
    const minimum: FeeRule = { ...perUnit, id: 'm', fixed: '0', minimum: '0.10' };
    const result = calculateFees([perUnit, perOrder, minimum], { ...amounts, items: '1.00', units: 3 });
    expect(result.status !== 'invalid' && result.fees.map((fee) => fee.amount)).toEqual(['0.24', '0.15', '0.30']);
  });

  it('reports an unknown rate as missing, and refuses a foreign or malformed rule', () => {
    const unknown = calculateFees([{ id: 'f', category: 'payment', percent: null, basis: ['items'] }], amounts);
    expect(unknown).toEqual({ status: 'incomplete', missing: ['fees[0].percent'], currency: 'USD', total: null, fees: [{ id: 'f', category: 'payment', amount: null }] });
    const codes = (rule: FeeRule) => {
      const result = calculateFees([rule], amounts);
      return result.status === 'invalid' ? result.issues.map((issue) => `${issue.path}:${issue.code}`) : [];
    };
    expect(codes({ id: 'f', category: 'payment', fixed: '0.30', currency: 'EUR' })).toEqual(['fees[0].currency:currency_mismatch']);
    expect(codes({ id: 'f', category: 'payment', percent: '101', basis: ['items'] })).toEqual(['fees[0].percent:out_of_range']);
    expect(codes({ id: 'f', category: 'payment', percent: '5' })).toEqual(['fees[0].basis:out_of_range']);
    expect(codes({ id: 'f', category: 'payment', fixed: '1.00', minimum: '2.00', maximum: '1.00' })).toEqual(['fees[0].minimum:conflict']);
    expect(codes({ id: 'f', category: 'payment', fixed: '0.305' })).toEqual(['fees[0].fixed:too_precise']);
    expect(codes({ id: 'f', category: 'payment', fixed: '1', rounding: 'nearest' as never })).toEqual(['fees[0].rounding:unknown_rounding']);
  });
});

describe('estimateSale', () => {
  it('prices one item (README example)', () => {
    const estimate = complete(estimateSale(sale));
    expect(estimate).toMatchObject({
      status: 'complete',
      revenue: { items: '39.99', shipping: '5.99', gross: '45.98' },
      tax: { amount: '3.68', remittedBy: 'marketplace', sellerPayable: '0.00' },
      fees: { total: '8.72', byCategory: { marketplace: '6.98', payment: '1.74' } },
      netProceeds: '37.26',
      sellingCosts: { shipping: '7.85', packaging: '0.65', total: '8.50' },
      costBasis: '12.43',
      profit: '16.33',
      marginPercent: '35.52',
      roiPercent: '131.38'
    });
  });

  it('counts discounts, other costs and credits, expected returns and seller-remitted tax', () => {
    const estimate = complete(
      estimateSale({
        currency: USD,
        rounding: 'half-up',
        unitPrice: '10.00',
        quantity: 2,
        orders: 3,
        discount: '1.00',
        buyerShipping: '2.00',
        tax: { amount: '1.50', remittedBy: 'seller' },
        handling: '0.50',
        otherCosts: [
          { id: 'ads', amount: '0.25' },
          { id: 'rebate', amount: '-0.10' }
        ],
        expectedReturns: { percentOfOrders: '10', costPerReturn: '5.00' },
        costBasis: '24.00',
        ratioScale: 1
      })
    );
    expect(estimate).toMatchObject({
      units: '6',
      orders: '3',
      revenue: { items: '57.00', shipping: '6.00', gross: '63.00' },
      tax: { amount: '4.50', remittedBy: 'seller', sellerPayable: '4.50' },
      sellingCosts: { handling: '1.50', other: '0.45', expectedReturns: '1.50', total: '3.45' },
      profit: '35.55',
      profitPerUnit: '5.93',
      marginPercent: '56.4',
      roiPercent: '148.1'
    });
  });

  it('keeps unknown inputs unknown and computes what it can', () => {
    const estimate = complete(estimateSale({ ...sale, unitCost: null, shippingCost: null }));
    expect(estimate.status).toBe('incomplete');
    expect(estimate.missing).toEqual(['unitCost', 'shippingCost']);
    expect(estimate.netProceeds).toBe('37.26');
    expect([estimate.costBasis, estimate.profit, estimate.marginPercent, estimate.roiPercent, estimate.sellingCosts.total]).toEqual([
      null,
      null,
      null,
      null,
      null
    ]);
    const noCost = complete(estimateSale({ currency: USD, rounding: 'half-up', unitPrice: '5.00' }));
    expect(noCost.missing).toEqual(['costBasis']);
    expect(noCost.revenue.gross).toBe('5.00');
  });

  it('returns null ratios for zero denominators', () => {
    const free = complete(estimateSale({ currency: USD, rounding: 'half-up', unitPrice: '0.00', costBasis: '0.00' }));
    expect([free.profit, free.marginPercent, free.roiPercent]).toEqual(['0.00', null, null]);
  });

  it('refuses malformed, conflicting and mixed-currency inputs', () => {
    const codes = (input: SaleInput) => {
      const result = estimateSale(input);
      return result.status === 'invalid' ? result.issues.map((issue) => `${issue.path}:${issue.code}`) : [];
    };
    expect(codes({ ...sale, unitPrice: 39.99 as never })).toEqual(['unitPrice:not_decimal']);
    expect(codes({ ...sale, bundlePrice: '10.00' })).toEqual(['bundlePrice:conflict']);
    expect(codes({ ...sale, costBasis: '1.00' })).toEqual(['costBasis:conflict']);
    expect(codes({ ...sale, discount: '40.00' })).toEqual(['discount:conflict']);
    expect(codes({ ...sale, fees: [{ ...fees[0]!, currency: 'CAD' }] })).toEqual(['fees[0].currency:currency_mismatch']);
    expect(codes({ ...sale, rounding: 'bankers' as never })).toEqual(['rounding:unknown_rounding']);
    expect(codes({ ...sale, orders: 0 })).toEqual(['orders:out_of_range']);
    expect(codes({ ...sale, shippingCost: '-1.00' })).toEqual(['shippingCost:negative']);
    expect(codes({ ...sale, unitPrice: '1'.repeat(65) })).toEqual(['unitPrice:not_decimal']);
  });

  it('stays exact at large quantities and prices', () => {
    const estimate = complete(
      estimateSale({
        currency: USD,
        rounding: 'half-up',
        unitPrice: '999999999999.99',
        quantity: '1000000000',
        orders: '1000000',
        fees: [{ id: 'f', category: 'marketplace', percent: '12.345', basis: ['items'] }],
        unitCost: '0.333333'
      })
    );
    expect(estimate.revenue.items).toBe('999999999999990000000000000.00');
    expect(estimate.fees.total).toBe('123449999999998765500000000.00');
    expect(estimate.costBasis).toBe('333333000000000.00');
    expect(cents(estimate.profit!)).toBe(cents(estimate.revenue.gross!) - cents(estimate.fees.total!) - cents(estimate.costBasis!));
  });

  it('handles zero- and three-decimal currencies', () => {
    const yen = complete(
      estimateSale({
        currency: { code: 'JPY', exponent: 0 },
        rounding: 'half-up',
        unitPrice: '1980',
        fees: [{ id: 'f', category: 'marketplace', percent: '10', basis: ['items'] }],
        unitCost: '700.5'
      })
    );
    expect([yen.fees.total, yen.costBasis, yen.profit]).toEqual(['198', '701', '1081']);
    const dinar = complete(
      estimateSale({
        currency: { code: 'KWD', exponent: 3 },
        rounding: 'half-even',
        unitPrice: '12.345',
        fees: [{ id: 'f', category: 'marketplace', percent: '10', basis: ['items'] }],
        costBasis: '5.000'
      })
    );
    expect([dinar.fees.total, dinar.profit]).toEqual(['1.234', '6.111']);
  });
});

describe('break-even and target prices', () => {
  it('finds the break-even and target prices (README example)', () => {
    const breakEven = breakEvenPrice(listing);
    if (breakEven.status === 'invalid') throw new Error('invalid');
    expect(breakEven.price).toBe('20.21');
    expect(complete(breakEven.estimate!).profit).toBe('0.00');
    expect(complete(estimateSale({ ...listing, unitPrice: '20.20' })).profit).toBe('-0.01');

    const margin = targetPrice(listing, { marginPercent: '25' });
    expect(margin.status !== 'invalid' && margin.price).toBe('31.60');
    const profit = targetPrice(listing, { profit: '10.00' });
    expect(profit.status !== 'invalid' && profit.price).toBe('32.32');
    const roi = targetPrice(listing, { roiPercent: '100' });
    expect(roi.status !== 'invalid' && roi.estimate?.status !== 'invalid' && cents(roi.estimate!.profit!) >= 1243n).toBe(true);
  });

  it('solves a bundle price when the plan is priced per bundle', () => {
    const result = breakEvenPrice({ currency: USD, rounding: 'half-up', bundlePrice: null, quantity: 4, costBasis: '20.00' });
    expect(result.status !== 'invalid' && [result.kind, result.price]).toEqual(['bundle', '20.00']);
  });

  it('reports an unreachable target and an incomplete plan', () => {
    const greedy = targetPrice({ ...listing, fees: [{ id: 'all', category: 'marketplace', percent: '100', basis: ['items'] }] }, { profit: '1.00' });
    expect(greedy.status !== 'invalid' && [greedy.reachable, greedy.price]).toEqual([false, null]);
    const unknown = breakEvenPrice({ ...listing, shippingCost: null });
    expect(unknown).toMatchObject({ status: 'incomplete', missing: ['shippingCost'], price: null, reachable: null });
    expect(breakEvenPrice({ currency: USD, rounding: 'half-up', unitPrice: '1.00', costBasis: '-5.00' })).toMatchObject({ price: '0.00' });
  });

  it('is exact on the grid for arbitrary fee rules (property)', () => {
    const amount = (max: bigint) => fc.bigInt({ min: 0n, max }).map((value) => (Number(value) / 100).toFixed(2));
    const rule = fc.record({
      percent: fc.integer({ min: 0, max: 4500 }).map((value) => (value / 100).toFixed(2)),
      fixed: amount(500n),
      per: fc.constantFrom('order', 'unit' as const),
      rounding: fc.constantFrom('half-up', 'half-even', 'down', 'up', 'ceiling', 'floor', 'half-down' as const),
      minimum: amount(300n),
      basis: fc.subarray(['items', 'shipping', 'tax'] as const, { minLength: 1 })
    }, { requiredKeys: ['percent', 'fixed', 'per', 'rounding', 'basis'] });
    fc.assert(
      fc.property(
        fc.array(rule, { maxLength: 3 }),
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 4 }),
        amount(100_000n),
        amount(2_000n),
        amount(2_000n),
        fc.constantFrom('half-up', 'half-even', 'down' as const),
        (rules, quantity, orders, costBasis, buyerShipping, shippingCost, rounding) => {
          const input: SaleInput = {
            currency: USD,
            rounding,
            quantity,
            orders,
            buyerShipping,
            shippingCost,
            tax: { percent: '7.25', basis: ['items'], remittedBy: 'marketplace' },
            fees: rules.map((r, index) => ({ id: `r${index}`, category: 'marketplace', ...r })),
            costBasis
          };
          const solved = breakEvenPrice(input);
          if (solved.status !== 'complete') throw new Error(JSON.stringify(solved));
          const profitAt = (price: bigint) => cents(complete(estimateSale({ ...input, unitPrice: (Number(price) / 100).toFixed(2) })).profit!);
          if (!solved.reachable) {
            expect(profitAt(10n ** 13n) < 0n).toBe(true);
            return;
          }
          const price = cents(solved.price!);
          expect(profitAt(price) >= 0n).toBe(true);
          if (price > 0n) expect(profitAt(price - 1n) < 0n).toBe(true);
        }
      ),
      { numRuns: 150 }
    );
  });
});

describe('scenarios, sensitivity and comparisons', () => {
  it('runs downside, base and upside (README example)', () => {
    const rows = estimateScenarios(sale, [
      { name: 'downside', priceChangePercent: '-20' },
      { name: 'base' },
      { name: 'upside', priceChangePercent: '15' }
    ]).map(({ name, estimate }) => [name, complete(estimate).price.amount, complete(estimate).profit]);
    expect(rows).toEqual([
      ['downside', '31.99', '9.72'],
      ['base', '39.99', '16.33'],
      ['upside', '45.99', '21.28']
    ]);
  });

  it('refuses to vary quantity against a fixed total cost basis', () => {
    const [row] = estimateScenarios({ ...listing, unitCost: undefined as never, costBasis: '12.43', unitPrice: '39.99' }, [{ name: 'more', orders: 2 }]);
    expect(row!.estimate.status === 'invalid' && row!.estimate.issues[0]!.code).toBe('conflict');
    const [negative] = estimateScenarios(sale, [{ name: 'gone', priceChangePercent: '-101' }]);
    expect(negative!.estimate.status === 'invalid' && negative!.estimate.issues[0]!.path).toBe('priceChangePercent');
  });

  it('tabulates prices and quantities', () => {
    const prices = priceSensitivity(listing, { from: '20.00', to: '22.00', step: '0.50' });
    if (prices.status === 'invalid') throw new Error('invalid');
    expect(prices.rows.map((row) => [row.price, complete(row.estimate).profit])).toEqual([
      ['20.00', '-0.17'],
      ['20.50', '0.24'],
      ['21.00', '0.65'],
      ['21.50', '1.07'],
      ['22.00', '1.47']
    ]);
    const quantities = quantitySensitivity(sale, { quantities: [1, 10, '100'], vary: 'orders' });
    if (quantities.status === 'invalid') throw new Error('invalid');
    expect(quantities.rows.map((row) => [row.quantity, complete(row.estimate).profit])).toEqual([
      ['1', '16.33'],
      ['10', '163.30'],
      ['100', '1633.00']
    ]);
    expect(priceSensitivity(listing, { from: '0.00', to: '100.00', step: '0.01' })).toMatchObject({ status: 'invalid' });
    expect(priceSensitivity(listing, { from: '5.00', to: '1.00', step: '1.00' })).toMatchObject({ status: 'invalid' });
  });

  it('compares single, bundle and whole-lot sales (README example)', () => {
    const comparison = compareSales([
      { name: 'singles', input: { ...listing, unitPrice: '39.99', orders: 20 } },
      { name: 'five-packs', input: { ...listing, bundlePrice: '179.00', quantity: 5, orders: 4, buyerShipping: '9.99', shippingCost: '12.40', packaging: '1.20' } },
      { name: 'whole-lot', input: { ...listing, bundlePrice: '520.00', quantity: 20, buyerShipping: '0.00', shippingCost: '38.00', packaging: '4.00' } }
    ]);
    if (comparison.status === 'invalid') throw new Error(JSON.stringify(comparison.issues));
    expect(comparison.ranking).toEqual(['singles', 'five-packs', 'whole-lot']);
    expect(comparison.options.map((o) => [o.name, complete(o.estimate).profit, complete(o.estimate).fees.total, o.profitVsFirst])).toEqual([
      ['singles', '326.60', '174.40', '0.00'],
      ['five-packs', '318.32', '134.64', '-8.28'],
      ['whole-lot', '138.00', '91.40', '-188.60']
    ]);
  });

  it('refuses to compare across currencies', () => {
    const result = compareSales([
      { name: 'a', input: sale },
      { name: 'b', input: { ...sale, currency: { code: 'EUR', exponent: 2 } } }
    ]);
    expect(result).toEqual({
      status: 'invalid',
      issues: [{ path: 'options[1].input.currency', code: 'currency_mismatch', message: 'every option must use the same currency and exponent' }]
    });
  });
});
