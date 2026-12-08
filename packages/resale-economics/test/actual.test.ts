import { describe, expect, it } from 'bun:test';
import fc from 'fast-check';

import { costBasisForUnits, estimateSale, reconcileSale, type ActualSaleInput, type FeeRule, type SaleInput } from '../src/index.ts';

const USD = { code: 'USD', exponent: 2 };
const cents = (value: string): bigint => BigInt(value.replace('.', ''));
const money = (value: bigint): string => {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(3, '0');
  return `${negative ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
};

const fees: FeeRule[] = [
  { id: 'final-value', category: 'marketplace', percent: '13.25', basis: ['items', 'shipping', 'tax'], fixed: '0.40' },
  { id: 'processing', category: 'payment', percent: '2.9', basis: ['items', 'shipping', 'tax'], fixed: '0.30' }
];
const planned: SaleInput = {
  currency: USD,
  rounding: 'half-even',
  unitPrice: '39.99',
  quantity: 2,
  buyerShipping: '5.99',
  tax: { percent: '8', basis: ['items', 'shipping'], remittedBy: 'marketplace' },
  shippingCost: '9.10',
  packaging: '0.65',
  fees,
  unitCost: '12.43'
};
// Two of the lot's 20 headphones, whose line landed cost was 248.60.
const basis = costBasisForUnits('248.60', 20, 2, { scale: 2, rounding: 'half-even' });
const actual: ActualSaleInput = {
  currency: USD,
  rounding: 'half-even',
  quantity: 2,
  itemRevenue: '79.98',
  buyerShipping: '5.99',
  tax: { amount: '6.88', remittedBy: 'marketplace' },
  fees: [
    { id: 'final-value', category: 'marketplace', amount: '12.70' },
    { id: 'processing', category: 'payment', amount: '2.99' }
  ],
  shippingCost: '9.10',
  packaging: '0.65',
  costBasis: basis,
  refunds: [
    { id: 'return-1', items: '39.99', tax: '3.20', feeCredit: '5.72', returnShipping: '6.40', unitsReturned: 1, restocked: true },
    { id: 'scuff', items: '5.00' }
  ],
  estimate: estimateSale(planned)
};

describe('reconcileSale', () => {
  it('reconciles a sale after a return and a partial refund (README example)', () => {
    expect(basis).toBe('24.86');
    const result = reconcileSale(actual);
    if (result.status === 'invalid') throw new Error(JSON.stringify(result.issues));
    expect(result).toMatchObject({
      status: 'complete',
      units: { sold: '2', returned: '1', restocked: '1', notRestocked: '1' },
      revenue: { items: '79.98', shipping: '5.99', gross: '85.97', refunded: '44.99', net: '40.98' },
      tax: { amount: '6.88', refunded: '3.20', remittedBy: 'marketplace', sellerPayable: '0.00' },
      fees: { charged: '15.69', credited: '5.72', net: '9.97' },
      netProceeds: '31.01',
      sellingCosts: { shipping: '9.10', packaging: '0.65', returnShipping: '6.40', total: '16.15' },
      costBasis: { sold: '24.86', returnedToInventory: '12.43', net: '12.43' },
      profit: '2.43',
      marginPercent: '5.93',
      roiPercent: '19.55',
      roiOnTotalCostPercent: '6.30',
      variance: { scale: 2, revenue: '-44.99', fees: '-5.72', sellingCosts: '6.40', costBasis: '-12.43', profit: '-33.24' }
    });
    const estimate = actual.estimate!;
    expect(estimate.status !== 'invalid' && estimate.profit).toBe('35.67');
  });

  it('keeps the basis of written-off units in the sale and splits odd bases exactly', () => {
    const writtenOff = reconcileSale({ ...actual, refunds: [{ id: 'r', items: '39.99', unitsReturned: 1, restocked: false }], estimate: undefined as never });
    expect(writtenOff.status !== 'invalid' && writtenOff.costBasis).toEqual({ sold: '24.86', returnedToInventory: '0.00', net: '24.86' });
    const odd = reconcileSale({ ...actual, quantity: 3, costBasis: '10.00', refunds: [{ id: 'r', unitsReturned: 2, restocked: true }], estimate: undefined as never });
    expect(odd.status !== 'invalid' && odd.costBasis).toEqual({ sold: '10.00', returnedToInventory: '6.67', net: '3.33' });
  });

  it('keeps seller-remitted tax out of profit but reports it as payable', () => {
    const result = reconcileSale({ ...actual, tax: { amount: '6.88', remittedBy: 'seller' } });
    expect(result.status !== 'invalid' && [result.tax?.sellerPayable, result.profit]).toEqual(['3.68', '2.43']);
  });

  it('keeps unknown figures unknown', () => {
    const result = reconcileSale({ ...actual, fees: [{ id: 'final-value', category: 'marketplace', amount: null }], costBasis: null });
    if (result.status === 'invalid') throw new Error('invalid');
    expect(result.status).toBe('incomplete');
    expect(result.missing).toEqual(['fees[0].amount', 'costBasis']);
    expect([result.fees.net, result.costBasis.net, result.profit, result.variance?.profit]).toEqual([null, null, null, null]);
    expect(result.revenue.net).toBe('40.98');
  });

  it('refuses impossible returns, foreign estimates and malformed input', () => {
    const codes = (input: ActualSaleInput) => {
      const result = reconcileSale(input);
      return result.status === 'invalid' ? result.issues.map((issue) => `${issue.path}:${issue.code}`) : [];
    };
    expect(codes({ ...actual, refunds: [{ id: 'r', unitsReturned: 3, restocked: true }] })).toEqual(['refunds:out_of_range']);
    expect(codes({ ...actual, refunds: [{ id: 'r', unitsReturned: 1 }] })).toEqual(['refunds[0].restocked:out_of_range']);
    expect(codes({ ...actual, refunds: [{ id: 'r', tax: '7.00' }] })).toEqual(['refunds:out_of_range']);
    expect(codes({ ...actual, estimate: estimateSale({ ...planned, currency: { code: 'EUR', exponent: 2 } }) })).toEqual([
      'estimate.currency:currency_mismatch'
    ]);
    expect(codes({ ...actual, estimate: estimateSale({ ...planned, unitPrice: 'x' }) })).toEqual(['estimate:out_of_range']);
    expect(codes({ ...actual, itemRevenue: '-1.00' })).toEqual(['itemRevenue:negative']);
    expect(codes({ ...actual, quantity: 0 })).toEqual(['quantity:out_of_range']);
  });

  it('warns about refunds above what was received', () => {
    const result = reconcileSale({ ...actual, refunds: [{ id: 'goodwill', items: '90.00' }] });
    expect(result.status !== 'invalid' && result.warnings.map((warning) => warning.message)).toEqual([
      'more item revenue was refunded than was received',
      'the sale lost money'
    ]);
  });

  it('balances: profit is revenue less refunds, fees, costs and kept basis (property)', () => {
    const amount = fc.bigInt({ min: 0n, max: 10n ** 9n });
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50 }),
        amount,
        amount,
        amount,
        fc.bigInt({ min: -(10n ** 6n), max: 10n ** 9n }),
        fc.array(fc.record({ items: amount, credit: amount, back: fc.integer({ min: 0, max: 5 }), restocked: fc.boolean() }), { maxLength: 4 }),
        (quantity, items, fee, costBasis, other, refunds) => {
          let left = quantity;
          const input: ActualSaleInput = {
            currency: USD,
            rounding: 'half-up',
            quantity,
            itemRevenue: money(items),
            fees: [{ id: 'f', category: 'marketplace', amount: money(fee) }],
            otherCosts: [{ id: 'o', amount: money(other) }],
            costBasis: money(costBasis),
            refunds: refunds.map((refund, index) => {
              const back = Math.min(refund.back, left);
              left -= back;
              return { id: `r${index}`, items: money(refund.items), feeCredit: money(refund.credit), unitsReturned: back, restocked: refund.restocked };
            })
          };
          const result = reconcileSale(input);
          if (result.status !== 'complete') throw new Error(JSON.stringify(result));
          const refunded = refunds.reduce((total, refund) => total + refund.items, 0n);
          const credited = refunds.reduce((total, refund) => total + refund.credit, 0n);
          expect(cents(result.profit!)).toBe(items - refunded - (fee - credited) - other - cents(result.costBasis.net!));
          expect(cents(result.costBasis.net!) + cents(result.costBasis.returnedToInventory!)).toBe(costBasis);
          const restocked = BigInt(result.units.restocked!);
          if (restocked === BigInt(quantity)) expect(result.costBasis.net).toBe('0.00');
        }
      )
    );
  });
});
