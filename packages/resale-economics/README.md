# @formless63/resale-economics

Exact arithmetic for buying and reselling goods: landed cost and cost allocation for a purchase, fees from
rules you supply, expected profit with break-even and target prices, scenarios and comparisons, and realized
profit after refunds and returns. Pure TypeScript, no third-party dependencies, runs in a browser.

It calculates economics, not market values. Prices and values come from you (or from a research tool); fee
schedules come from you as rules. Nothing here knows any platform's fees, fetches anything or converts currency.

```bash
npm install @formless63/resale-economics
```

## Conventions

- **Money** is a plain decimal string (`"39.99"`, `"-12.00"`) in and out, and `bigint` inside
  (`@formless63/exact-decimal`). Numbers, exponents (`"1e3"`), separators and strings over 64 characters are
  refused.
- **Every call states its currency and rounding**: `currency: { code: 'USD', exponent: 2 }` (exponent 0 to 4,
  so `JPY` 0 and `KWD` 3 work) and `rounding` (`half-up` = half away from zero, `half-even`, `half-down`,
  `up`, `down`, `ceiling`, `floor`). An amount with more decimals than the currency is refused, not rounded.
  Amounts in another currency (a fee rule, a cost or an estimate with a different `currency`) are refused:
  convert them yourself first.
- **Unknown is not zero.** `null` means unknown: every figure that depends on it is `null`, its path is listed
  in `missing`, and `status` is `incomplete`. Omitting an optional cost or adjustment (shipping, packaging, a
  discount, a fee bound, `unitsReturned`) means it does not apply. Omitting something the figures need (a
  price, a cost basis, an amount on a cost or a fee) is reported as missing, exactly like `null`.
- **Results** are `{ status: 'complete' | 'incomplete', missing, warnings, ...figures }` or
  `{ status: 'invalid', issues: [{ path, code, message }] }`. Calculators never throw for bad data. `allocate`
  and `costBasisForUnits` are plain helpers and throw `ResaleEconomicsError` (`kind: 'invalid_input'`, `code`,
  `path`) instead.
- **Ratios** are percentage strings with `ratioScale` decimals (default 2), or `null` when the denominator is
  zero (an ROI also when it is negative). `marginPercent` is profit over revenue. `roiPercent` is profit over
  cost basis; `roiOnTotalCostPercent` is profit over everything spent (cost basis, fees and selling costs).
  Pick the reading you report; both are always returned.
- **Cost bases are signed** (`unitCost`, `costBasis`, a line's landed cost): credits can exceed a cost, which
  `landedCost` warns about. A non-positive basis leaves `roiPercent` null.

## Worked example 1: a liquidation lot

A lot of three lines bought for 400.00, with a buyer's premium, sales tax and an early-payment discount spread
by estimated value, freight spread by weight, and a trip to collect it kept out of the cost basis.

```ts
import { landedCost } from '@formless63/resale-economics';

const lot = landedCost({
  currency: { code: 'USD', exponent: 2 },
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
});
// lines:  blenders     landedCost '211.38'  unitCost '35.230000'
//         headphones   landedCost '248.60'  unitCost '12.430000'
//         cookware-set landedCost '88.22'   unitCost '88.220000'
// totals: { landed: '548.20', nonCapitalized: '18.50', all: '566.70', components: { goods: '400.00', ... } }
```

Each capitalized cost is split with largest-remainder rounding, so its shares add up to it exactly; the freight
of 85.00 by weight 42 : 16 : 22 is 44.625 / 17 / 23.375, and the tied half cent goes to the earlier line
(`44.63`, `17.00`, `23.37`). The lines therefore add up to the lot exactly. `allocations` lists every cost's
shares for audit, and each line's `components` breaks its cost down by kind.

- **Bases:** `quantity`, `cost` (the line's own purchase price), `value` (estimated resale value), `weight`
  (physical weight), `equal` (same share per line), `explicit` (`explicitWeight`). Set one for the lot and
  override it per cost. A zero weight receives nothing; a non-zero cost with no weight to split it by is
  `invalid` (`zero_weight`), never spread equally.
- **Lines** may carry their own price (`unitCost`, or `extendedCost` for a bundle; both must agree), and a cost
  with `lineId` is charged to that line only. Discounts and credits are negative.
- **Weights** (`value`, `weight`, `explicitWeight`) may have up to 12 decimals in `landedCost`; `allocate`
  takes any weight a 64-character decimal string can hold.
- **Precision:** `allocationScale` (up to exponent + 12) keeps sub-cent shares through allocation;
  `unitCost` is rounded at `unitCostScale` (default `allocationScale + 4`) and `unitCostExact` says whether it
  was. For the basis of units actually sold, use `costBasisForUnits`, which never drifts:

```ts
import { costBasisForUnits } from '@formless63/resale-economics';

costBasisForUnits('248.60', 20, 2, { scale: 2, rounding: 'half-even' }); // '24.86' for the first two
costBasisForUnits('10.00', 3, 1, { consumed: 1, scale: 2, rounding: 'half-even' }); // '3.34': 3.33 + 3.34 + 3.33 = 10.00
```

## Worked example 2: pricing one item

```ts
import { breakEvenPrice, estimateSale, estimateScenarios, targetPrice, type FeeRule } from '@formless63/resale-economics';

// Your platform's rules, as you understand them today. Nothing is built in.
const fees: FeeRule[] = [
  { id: 'final-value', category: 'marketplace', percent: '13.25', basis: ['items', 'shipping', 'tax'], fixed: '0.40' },
  { id: 'processing', category: 'payment', percent: '2.9', basis: ['items', 'shipping', 'tax'], fixed: '0.30' }
];
const listing = {
  currency: { code: 'USD', exponent: 2 },
  rounding: 'half-even',
  buyerShipping: '5.99',
  tax: { percent: '8', basis: ['items', 'shipping'], remittedBy: 'marketplace' },
  shippingCost: '7.85',
  packaging: '0.65',
  fees,
  unitCost: '12.43' // from the lot above
} as const;

estimateSale({ ...listing, unitPrice: '39.99' });
// revenue { items '39.99', shipping '5.99', gross '45.98' }, tax { amount '3.68', sellerPayable '0.00' }
// fees { total '8.72', byCategory { marketplace '6.98', payment '1.74' } }, netProceeds '37.26'
// sellingCosts.total '8.50', costBasis '12.43', profit '16.33', marginPercent '35.52', roiPercent '131.38'

breakEvenPrice(listing).price;                          // '20.21' (profit 0.00; at 20.20 it is -0.01)
targetPrice(listing, { marginPercent: '25' }).price;    // '31.60'
targetPrice(listing, { profit: '10.00' }).price;        // '32.32'

estimateScenarios({ ...listing, unitPrice: '39.99' }, [
  { name: 'downside', priceChangePercent: '-20' },     // price '31.99', profit '9.72'
  { name: 'base' },                                     // price '39.99', profit '16.33'
  { name: 'upside', priceChangePercent: '15' }          // price '45.99', profit '21.28'
]);
```

- **A plan** is `orders` identical orders of `quantity` units, priced per unit (`unitPrice`) or per order
  (`bundlePrice`). Shipping, packaging, handling, discounts, tax and `otherCosts` are per order.
- **Revenue** is item revenue after `discount` plus buyer-paid shipping. **Sales tax** (`amount`, or `percent`
  of items and/or shipping so it follows the price) is never revenue; `sellerPayable` shows what the seller
  must remit. Fee rules may still charge on it (`basis: ['tax']`).
- **Fee rules:** each application charges `round(basis × percent / 100) + fixed`, then applies `minimum` and
  `maximum`. `per: 'unit'` charges each unit on its share of the basis. `rounding` per rule, else the call's.
  `category` is `marketplace`, `payment`, `advertising`, `shipping` or `other`. `calculateFees` evaluates rules
  on their own.
- **Expected returns:** `{ percentOfOrders, costPerReturn }` adds `orders × percent × cost` as a selling cost.
- **Prices solved** (`breakEvenPrice`, `targetPrice` with `profit`, `marginPercent` or `roiPercent`) are the
  true lowest price on the currency's grid that meets the target. Rounded fees and tax make profit dip as the
  price rises (with the fees above and a unit cost of 18.35, 27.37 breaks even, 27.38 does not, 27.39 does again), so the solver bounds
  the rounding from the rules, quantity and orders and checks every candidate price exactly, lowest first. The
  input's own price is ignored, and prices where the discount would exceed the item price are not searched.
  `reachable: true` with a `price`; `false` when provably no price reaches the target; `null` with a `reason`
  when it cannot be known (missing inputs, an ROI target on a zero or negative cost basis, a price beyond about
  10^30 smallest units, or, with code `not_certified`, fee percentages so close to cancelling the price that
  100000 checks cannot certify the answer). A target names exactly one of `profit`, `marginPercent` and
  `roiPercent`; more than one is a `conflict`.
- **Scenarios** may change anything, including `rounding` (the price change then rounds that way); a scenario
  in another currency or exponent is refused.
- **Tables:** `priceSensitivity(input, { from, to, step })` and `quantitySensitivity(input, { quantities, vary:
  'orders' | 'quantity' })`, at most 1001 rows. Varying quantity needs `unitCost`, not a total `costBasis`.

## Worked example 3: singles, bundles or the whole lot

```ts
import { compareSales } from '@formless63/resale-economics';

compareSales([
  { name: 'singles', input: { ...listing, unitPrice: '39.99', orders: 20 } },
  { name: 'five-packs', input: { ...listing, bundlePrice: '179.00', quantity: 5, orders: 4, buyerShipping: '9.99', shippingCost: '12.40', packaging: '1.20' } },
  { name: 'whole-lot', input: { ...listing, bundlePrice: '520.00', quantity: 20, buyerShipping: '0.00', shippingCost: '38.00', packaging: '4.00' } }
]);
// singles     profit '326.60'  fees '174.40'  profitVsFirst '0.00'
// five-packs  profit '318.32'  fees '134.64'  profitVsFirst '-8.28'
// whole-lot   profit '138.00'  fees '91.40'   profitVsFirst '-188.60'
// ranking ['singles', 'five-packs', 'whole-lot']
```

Every option must use the same currency and exponent.

## Worked example 4: actual profit after a return and a partial refund

Two headphones sold in one order. One came back and was restocked; the buyer of the other got 5.00 back for
a scuff.

```ts
import { costBasisForUnits, estimateSale, reconcileSale } from '@formless63/resale-economics';

reconcileSale({
  currency: { code: 'USD', exponent: 2 },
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
  costBasis: costBasisForUnits('248.60', 20, 2, { scale: 2, rounding: 'half-even' }), // '24.86'
  refunds: [
    { id: 'return-1', items: '39.99', tax: '3.20', feeCredit: '5.72', returnShipping: '6.40', unitsReturned: 1, restocked: true },
    { id: 'scuff', items: '5.00' }
  ],
  estimate: estimateSale({ ...listing, unitPrice: '39.99', quantity: 2, shippingCost: '9.10' }) // profit '35.67'
});
// revenue   { gross '85.97', refunded '44.99', net '40.98' }
// fees      { charged '15.69', credited '5.72', net '9.97' }, netProceeds '31.01'
// sellingCosts.total '16.15' (including return postage '6.40')
// units     { sold '2', returned '1', restocked '1', notRestocked '1' }
// costBasis { sold '24.86', returnedToInventory '12.43', net '12.43' }
// profit '2.43', marginPercent '5.93', roiPercent '19.55'
// tax       { amount '6.88', refunded '3.20', sellerPayable '0.00' }   (never in profit)
// roiOnTotalCostPercent '6.30'
// variance  { scale 2, revenue '-44.99', fees '-5.72', sellingCosts '6.40', costBasis '-12.43', profit '-33.24' }
```

Restocked units take their share of the basis back to inventory (`C(q) − C(q − r)` with
`C(k) = round(basis × k / q)`), so kept and returned shares add up to the basis exactly; written-off units
(`restocked: false`) keep theirs in the sale. Fee lines are signed, so a credit can also be a negative fee.
`variance` is actual minus estimate; `revenue` compares net revenue with the estimate's gross revenue. An
estimate in the same currency with another exponent is compared at the finer scale (`variance.scale`); a figure
the estimate did not know is `null` and listed in `missing`. `netProceeds` never includes sales tax: when the
seller remits it, the payout also carries `tax.sellerPayable`, which is owed onward.

## Errors and limits

- Issue codes: `not_decimal`, `too_precise`, `negative`, `not_integer`, `out_of_range`, `currency_mismatch`,
  `unknown_rounding`, `zero_weight`, `conflict`, `duplicate_id`, `unknown_reference`, `too_many_rows`, and
  `not_certified` (only as a solved price's `reason`, see above).
- Warnings (results still returned): a negative line landed cost, a plan or sale that loses money, refunds
  above what was received.
- Quantities are whole units (a safe integer, or a string of digits for larger counts). Goods sold by weight
  or length need a whole unit such as grams.
- At most 100000 acquisition lines, 100 fee rules per calculation and 1001 sensitivity rows. Prices are solved up to about 10^30 of the
  smallest unit.
- Not here: market values or comparable sales, exchange rates, income tax, accounting entries, inventory
  tracking, or any platform's fee schedule.

`@formless63/recurring-costs` keeps its own fixed-scale money for subscriptions; this package does not depend
on it.
