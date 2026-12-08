import { describe, expect, it } from 'bun:test';
import fc from 'fast-check';

import { ResaleEconomicsError, allocate, costBasisForUnits, landedCost, type LandedCostInput } from '../src/index.ts';

const USD = { code: 'USD', exponent: 2 };
const units = (value: string): bigint => BigInt(value.replace('.', ''));
const money = (value: bigint, scale: number): string => {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, '0');
  return `${negative ? '-' : ''}${digits.slice(0, digits.length - scale)}${scale ? `.${digits.slice(digits.length - scale)}` : ''}`;
};

describe('allocate', () => {
  it('splits by largest remainder, earlier index winning ties', () => {
    expect(allocate('100.00', ['1', '1', '1'], { scale: 2 })).toEqual({ shares: ['33.34', '33.33', '33.33'], unallocated: '0.00' });
    expect(allocate('10', ['0.5', '0.25', '0.25'], { scale: 0 }).shares).toEqual(['5', '3', '2']);
    expect(allocate('0.05', ['3', '3', '4'], { scale: 2 }).shares).toEqual(['0.02', '0.01', '0.02']);
  });

  it('gives a zero weight nothing, and reports the total unallocated when every weight is zero', () => {
    expect(allocate('9.99', ['0', '1', '0'], { scale: 2 }).shares).toEqual(['0.00', '9.99', '0.00']);
    expect(allocate('9.99', ['0', '0'], { scale: 2 })).toEqual({ shares: ['0.00', '0.00'], unallocated: '9.99' });
    expect(allocate('9.99', [], { scale: 2 })).toEqual({ shares: [], unallocated: '9.99' });
  });

  it('carries a negative total on the magnitude', () => {
    expect(allocate('-0.03', ['1', '1', '1'], { scale: 2 }).shares).toEqual(['-0.01', '-0.01', '-0.01']);
    expect(allocate('-100.00', ['1', '1', '1'], { scale: 2 }).shares).toEqual(['-33.34', '-33.33', '-33.33']);
  });

  it('works at three-decimal and zero-decimal currencies and at finer scales', () => {
    expect(allocate('1.000', ['1', '2'], { scale: 3 }).shares).toEqual(['0.333', '0.667']);
    expect(allocate('1000', ['1', '2'], { scale: 0 }).shares).toEqual(['333', '667']);
    expect(allocate('1.00', ['1', '2'], { scale: 6 }).shares).toEqual(['0.333333', '0.666667']);
  });

  it('refuses malformed arguments', () => {
    expect(() => allocate('1.005', ['1'], { scale: 2 })).toThrow(ResaleEconomicsError);
    expect(() => allocate('1e3', ['1'], { scale: 2 })).toThrow(/total/);
    expect(() => allocate('1.00', ['-1', '2'], { scale: 2 })).toThrow(/weights\[0\]/);
    expect(() => allocate('1.00', ['1'], { scale: -1 })).toThrow(/scale/);
    try {
      allocate('1.00', ['x'], { scale: 2 });
    } catch (error) {
      expect(error).toBeInstanceOf(ResaleEconomicsError);
      expect((error as ResaleEconomicsError).code).toBe('not_decimal');
      expect((error as ResaleEconomicsError).kind).toBe('invalid_input');
    }
  });

  it('stays exact at extreme values', () => {
    const total = '123456789012345678901234567.89';
    const { shares } = allocate(total, ['1', '1', '1', '7'], { scale: 2 });
    expect(shares.map(units).reduce((a, b) => a + b, 0n)).toBe(units(total));
    expect(shares[3]).toBe('86419752308641975230864197.52');
  });

  it('conserves the total and stays within one unit of the exact share (property)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }),
        fc.array(fc.bigInt({ min: 0n, max: 10n ** 12n }), { minLength: 1, maxLength: 30 }),
        fc.integer({ min: 0, max: 6 }),
        (total, weights, scale) => {
          const result = allocate(money(total, scale), weights.map(String), { scale });
          const shares = result.shares.map((share) => BigInt(share.replace('.', '')));
          const weightTotal = weights.reduce((a, b) => a + b, 0n);
          if (weightTotal === 0n) {
            expect(result.unallocated).toBe(money(total, scale));
            return;
          }
          expect(shares.reduce((a, b) => a + b, 0n)).toBe(total);
          shares.forEach((share, index) => {
            const exact = total * weights[index]!; // share × weightTotal should be within weightTotal of this
            const difference = share * weightTotal - exact;
            expect(difference < weightTotal && difference > -weightTotal).toBe(true);
            if (weights[index] === 0n) expect(share).toBe(0n);
          });
          // A credit splits exactly like a charge.
          expect(allocate(money(-total, scale), weights.map(String), { scale }).shares.map((s) => BigInt(s.replace('.', '')))).toEqual(
            shares.map((share) => -share)
          );
        }
      )
    );
  });
});

describe('costBasisForUnits', () => {
  it('telescopes so that one-at-a-time sales add up to the line cost', () => {
    const options = { scale: 2, rounding: 'half-even' } as const;
    const parts = [0, 1, 2].map((consumed) => costBasisForUnits('10.00', 3, 1, { ...options, consumed }));
    expect(parts).toEqual(['3.33', '3.34', '3.33']);
    expect(costBasisForUnits('10.00', 3, 3, options)).toBe('10.00');
    expect(costBasisForUnits('10.00', 3, 0, options)).toBe('0.00');
  });

  it('rounds a finer-scale line cost once', () => {
    expect(costBasisForUnits('0.333333', 1, 1, { scale: 2, rounding: 'half-up' })).toBe('0.33');
    expect(costBasisForUnits('-10.00', 3, 1, { scale: 2, rounding: 'half-up' })).toBe('-3.33');
  });

  it('refuses taking more units than the line has', () => {
    expect(() => costBasisForUnits('10.00', 3, 2, { consumed: 2, scale: 2, rounding: 'half-up' })).toThrow(/exceeds/);
    expect(() => costBasisForUnits('10.00', 0, 0, { scale: 2, rounding: 'half-up' })).toThrow(/quantity/);
    expect(() => costBasisForUnits('10.00', 3, 1, { scale: 2, rounding: 'nearest' as never })).toThrow(/rounding/);
  });

  it('adds up to the line cost however the line is split (property)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 15n), max: 10n ** 18n }),
        fc.array(fc.integer({ min: 1, max: 50 }), { minLength: 1, maxLength: 20 }),
        fc.constantFrom('half-up', 'half-even', 'down', 'up', 'floor', 'ceiling', 'half-down' as const),
        (total, sales, rounding) => {
          const quantity = sales.reduce((a, b) => a + b, 0);
          let consumed = 0;
          let sum = 0n;
          for (const sale of sales) {
            sum += BigInt(costBasisForUnits(money(total, 4), quantity, sale, { consumed, scale: 4, rounding }).replace('.', ''));
            consumed += sale;
          }
          expect(sum).toBe(total);
        }
      )
    );
  });
});

describe('landedCost', () => {
  const lot: LandedCostInput = {
    currency: USD,
    rounding: 'half-even',
    basis: 'value',
    lines: [
      { id: 'blenders', quantity: 6, value: '360.00', weight: '42' },
      { id: 'headphones', quantity: 20, value: '500.00', weight: '16' },
      { id: 'cookware-set', quantity: 1, value: '140.00', weight: '22' }
    ],
    costs: [
      { id: 'lot-price', kind: 'goods', amount: '400.00', capitalized: true },
      { id: 'buyer-premium', kind: 'fee', amount: '40.00', capitalized: true },
      { id: 'sales-tax', kind: 'tax', amount: '35.20', capitalized: true },
      { id: 'early-payment', kind: 'discount', amount: '-12.00', capitalized: true },
      { id: 'freight', kind: 'freight', amount: '85.00', capitalized: true, basis: 'weight' },
      { id: 'travel', kind: 'other', amount: '18.50', capitalized: false }
    ]
  };

  it('prices a liquidation lot (README example)', () => {
    const result = landedCost(lot);
    if (result.status === 'invalid') throw new Error(JSON.stringify(result.issues));
    expect(result.status).toBe('complete');
    expect(result.lines.map((line) => [line.id, line.landedCost, line.unitCost])).toEqual([
      ['blenders', '211.38', '35.230000'],
      ['headphones', '248.60', '12.430000'],
      ['cookware-set', '88.22', '88.220000']
    ]);
    expect(result.lines[0]!.components).toEqual({
      goods: '144.00',
      discount: '-4.32',
      freight: '44.63',
      tax: '12.67',
      duty: '0.00',
      fee: '14.40',
      other: '0.00'
    });
    // Freight 85.00 by weight 42:16:22 is 44.625 / 17 / 23.375: the tie goes to the earlier line.
    expect(result.allocations.find((a) => a.costId === 'freight')!.shares).toEqual(['44.63', '17.00', '23.37']);
    expect(result.totals).toEqual({
      components: { goods: '400.00', discount: '-12.00', freight: '85.00', tax: '35.20', duty: '0.00', fee: '40.00', other: '0.00' },
      landed: '548.20',
      nonCapitalized: '18.50',
      all: '566.70'
    });
  });

  it('combines own purchase prices, line-scoped costs, bundles and every basis', () => {
    const result = landedCost({
      currency: USD,
      rounding: 'half-up',
      basis: 'quantity',
      lines: [
        { id: 'a', quantity: 3, unitCost: '2.50', explicitWeight: '1' },
        { id: 'b', quantity: '1', extendedCost: '10.00', explicitWeight: '3' },
        { id: 'c', quantity: 2, unitCost: '1.25', extendedCost: '2.50', explicitWeight: '0' }
      ],
      costs: [
        { id: 'ship', kind: 'freight', amount: '6.00', capitalized: true },
        { id: 'cost-based', kind: 'fee', amount: '1.00', capitalized: true, basis: 'cost' },
        { id: 'flat', kind: 'other', amount: '0.10', capitalized: true, basis: 'equal' },
        { id: 'explicit', kind: 'duty', amount: '4.00', capitalized: true, basis: 'explicit' },
        { id: 'repair', kind: 'other', amount: '3.00', capitalized: true, lineId: 'b' }
      ]
    });
    if (result.status === 'invalid') throw new Error(JSON.stringify(result.issues));
    expect(result.allocations.map((a) => a.shares)).toEqual([
      ['3.00', '1.00', '2.00'],
      ['0.38', '0.50', '0.12'],
      ['0.04', '0.03', '0.03'],
      ['1.00', '3.00', '0.00'],
      ['0.00', '3.00', '0.00']
    ]);
    expect(result.lines.map((line) => line.landedCost)).toEqual(['11.92', '17.53', '4.65']);
    expect(result.totals.landed).toBe('34.10');
    expect(result.lines[2]!.unitCost).toBe('2.325000');
  });

  it('keeps sub-cent precision when asked and flags an inexact unit cost', () => {
    const result = landedCost({
      currency: USD,
      rounding: 'half-up',
      basis: 'equal',
      allocationScale: 6,
      unitCostScale: 4,
      lines: [
        { id: 'a', quantity: 3 },
        { id: 'b', quantity: 1 },
        { id: 'c', quantity: 1 }
      ],
      costs: [{ id: 'lot', kind: 'goods', amount: '100.00', capitalized: true }]
    });
    if (result.status === 'invalid') throw new Error(JSON.stringify(result.issues));
    expect(result.lines.map((line) => line.landedCost)).toEqual(['33.333334', '33.333333', '33.333333']);
    expect(result.lines[0]!.unitCost).toBe('11.1111');
    expect(result.lines[0]!.unitCostExact).toBe(false);
    expect(result.lines[1]!.unitCost).toBe('33.3333');
    expect(result.lines[1]!.unitCostExact).toBe(false);
    expect(result.totals.landed).toBe('100.000000');
  });

  it('works for zero- and three-decimal currencies', () => {
    const yen = landedCost({
      currency: { code: 'JPY', exponent: 0 },
      rounding: 'half-up',
      basis: 'quantity',
      lines: [
        { id: 'a', quantity: 1 },
        { id: 'b', quantity: 2 }
      ],
      costs: [{ id: 'lot', kind: 'goods', amount: '1000', capitalized: true }]
    });
    expect(yen.status !== 'invalid' && yen.lines.map((line) => line.landedCost)).toEqual(['333', '667']);
    const dinar = landedCost({
      currency: { code: 'KWD', exponent: 3 },
      rounding: 'half-up',
      basis: 'quantity',
      lines: [{ id: 'a', quantity: 3, unitCost: '1.234' }],
      costs: [{ id: 'f', kind: 'freight', amount: '0.001', capitalized: true }]
    });
    expect(dinar.status !== 'invalid' && dinar.lines[0]!.landedCost).toBe('3.703');
    expect(dinar.status !== 'invalid' && dinar.lines[0]!.unitCost).toBe('1.2343333');
  });

  it('leaves unknown inputs unknown and says which', () => {
    const result = landedCost({
      ...lot,
      lines: [lot.lines[0]!, { ...lot.lines[1]!, value: null }, lot.lines[2]!],
      costs: [...lot.costs!, { id: 'duty', kind: 'duty', amount: null, capitalized: true, basis: 'quantity' }]
    });
    if (result.status === 'invalid') throw new Error(JSON.stringify(result.issues));
    expect(result.status).toBe('incomplete');
    expect(result.missing).toEqual(['costs[6].amount', 'lines[1].value']);
    expect(result.lines.map((line) => line.landedCost)).toEqual([null, null, null]);
    expect(result.lines[0]!.components.freight).toBe('44.63');
    expect(result.lines[0]!.components.goods).toBeNull();
    expect(result.totals.landed).toBeNull();
    expect(result.totals.components.goods).toBe('400.00');
    expect(result.totals.nonCapitalized).toBe('18.50');
  });

  it('refuses a foreign-currency cost, a zero denominator, conflicts and malformed amounts', () => {
    const issues = (input: LandedCostInput): string[] => {
      const result = landedCost(input);
      return result.status === 'invalid' ? result.issues.map((issue) => `${issue.path}:${issue.code}`) : [];
    };
    expect(issues({ ...lot, costs: [{ id: 'f', kind: 'freight', amount: '5.00', capitalized: true, currency: 'EUR' }] })).toEqual([
      'costs[0].currency:currency_mismatch'
    ]);
    expect(
      issues({ ...lot, lines: lot.lines.map((line) => ({ ...line, weight: '0' })), costs: [{ id: 'f', kind: 'freight', amount: '5.00', capitalized: true, basis: 'weight' }] })
    ).toEqual(['costs[0].basis:zero_weight']);
    expect(issues({ ...lot, lines: [{ id: 'x', quantity: 2, unitCost: '1.00', extendedCost: '3.00' }], costs: [] })).toEqual([
      'lines[0].extendedCost:conflict'
    ]);
    expect(issues({ ...lot, costs: [{ id: 'd', kind: 'discount', amount: '5.00', capitalized: true }] })).toEqual(['costs[0].amount:out_of_range']);
    expect(issues({ ...lot, costs: [{ id: 'd', kind: 'freight', amount: 5 as never, capitalized: true }] })).toEqual(['costs[0].amount:not_decimal']);
    expect(issues({ ...lot, costs: [{ id: 'd', kind: 'freight', amount: '5.001', capitalized: true }] })).toEqual(['costs[0].amount:too_precise']);
    expect(issues({ ...lot, costs: [{ id: 'd', kind: 'freight', amount: '5.00', capitalized: true, lineId: 'nope' }] })).toEqual([
      'costs[0].lineId:unknown_reference'
    ]);
    expect(issues({ ...lot, lines: [lot.lines[0]!, lot.lines[0]!] })).toEqual(['lines[1].id:duplicate_id']);
    expect(issues({ ...lot, lines: [{ id: 'x', quantity: 0 }] })).toEqual(['lines[0].quantity:out_of_range']);
    expect(issues({ ...lot, lines: [{ id: 'x', quantity: 1.5 }] })).toEqual(['lines[0].quantity:not_integer']);
    expect(issues({ ...lot, currency: { code: 'usd', exponent: 2 } })).toEqual(['currency.code:out_of_range']);
    expect(issues({ ...lot, currency: { code: 'USD', exponent: 5 } })).toEqual(['currency.exponent:out_of_range']);
    expect(issues({ ...lot, lines: [] })).toEqual(['lines:out_of_range']);
  });

  it('warns when credits exceed a line cost', () => {
    const result = landedCost({
      currency: USD,
      rounding: 'half-up',
      basis: 'equal',
      lines: [{ id: 'a', quantity: 1, unitCost: '1.00' }],
      costs: [{ id: 'rebate', kind: 'discount', amount: '-2.00', capitalized: true }]
    });
    expect(result.status !== 'invalid' && result.lines[0]!.landedCost).toBe('-1.00');
    expect(result.status !== 'invalid' && result.warnings.map((w) => w.code)).toEqual(['negative']);
  });

  it('stays exact with huge quantities and amounts', () => {
    const result = landedCost({
      currency: USD,
      rounding: 'half-up',
      basis: 'quantity',
      lines: [
        { id: 'a', quantity: '900000000000000000000', unitCost: '0.01' },
        { id: 'b', quantity: Number.MAX_SAFE_INTEGER }
      ],
      costs: [{ id: 'f', kind: 'freight', amount: '99999999999999999999999.99', capitalized: true }]
    });
    if (result.status === 'invalid') throw new Error(JSON.stringify(result.issues));
    expect(result.lines[0]!.components.goods).toBe('9000000000000000000.00');
    const sum = result.lines.reduce((total, line) => total + units(line.landedCost!), 0n);
    expect(sum).toBe(units(result.totals.landed!));
  });

  it('conserves capitalized cost across lines for any lot (property)', () => {
    const amount = fc.bigInt({ min: -(10n ** 9n), max: 10n ** 12n }).map((value) => money(value, 2));
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            quantity: fc.integer({ min: 1, max: 10_000 }),
            value: fc.bigInt({ min: 0n, max: 10n ** 9n }).map((value) => money(value, 2)),
            weight: fc.bigInt({ min: 1n, max: 10n ** 6n }).map((value) => money(value, 3)),
            unitCost: fc.bigInt({ min: 0n, max: 10n ** 6n }).map((value) => money(value, 2))
          }, { requiredKeys: ['quantity', 'value', 'weight'] }),
          { minLength: 1, maxLength: 12 }
        ),
        fc.array(fc.record({ amount, basis: fc.constantFrom('quantity', 'weight', 'equal' as const), capitalized: fc.boolean() }), { maxLength: 8 }),
        fc.integer({ min: 2, max: 8 }),
        (lines, costs, allocationScale) => {
          const result = landedCost({
            currency: USD,
            rounding: 'half-even',
            basis: 'quantity',
            allocationScale,
            lines: lines.map((line, index) => ({ id: `l${index}`, ...line })),
            costs: costs.map((cost, index) => ({ id: `c${index}`, kind: 'other', ...cost }))
          });
          if (result.status === 'invalid') throw new Error(JSON.stringify(result.issues));
          const lineSum = result.lines.reduce((total, line) => total + units(line.landedCost!), 0n);
          expect(lineSum).toBe(units(result.totals.landed!));
          const capitalized = costs.filter((cost) => cost.capitalized).reduce((total, cost) => total + units(cost.amount), 0n);
          const goods = lines.reduce((total, line) => total + (line.unitCost === undefined ? 0n : units(line.unitCost) * BigInt(line.quantity)), 0n);
          expect(units(result.totals.landed!)).toBe((capitalized + goods) * 10n ** BigInt(allocationScale - 2));
        }
      )
    );
  });
});
