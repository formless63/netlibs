# @formless63/exact-decimal

Exact decimals for money: strings in and out, `bigint` minor units inside. Parsing is bounded, rounding happens
only in a mode you name, and a quotient says whether it is exact. No dependencies, runs in a browser.

```ts
import { decimalGrammar, divideRounded, formatDecimal, formatUnits, rescaleExact, roundUnits, sumDecimals } from '@formless63/exact-decimal';

const amounts = decimalGrammar({ signed: true, maxFractionDigits: 4 });
const price = amounts.parse('12.50')!;               // { units: 1250n, scale: 2 }
amounts.parse('1,250.00');                           // null: not a plain decimal

rescaleExact(price, 2);                              // 1250n, cents
rescaleExact(amounts.parse('12.505')!, 2);           // null: would lose a digit
roundUnits(12505n, 3, 2, 'half-even');               // 1250n
formatUnits(1250n, 2);                               // '12.50'
formatDecimal(sumDecimals([price, amounts.parse('-0.005')!])); // '12.495'

divideRounded(price, { units: 3n, scale: 0 }, { minScale: 2, maxScale: 6, rounding: 'half-up' });
// { value: { units: 4166667n, scale: 6 }, exact: false }
```

A `Decimal` is `{ units, scale }`: `units / 10^scale`.

- **Parsing:** `decimalGrammar(options)` returns `parse` and `pattern`, one regular expression for a schema
  library. Options are `signed` and `leadingZeros` (both off), `maxIntegerDigits` (30), `maxFractionDigits` (12)
  and `maxLength`. Exponents, `+`, grouping, spaces, `.5`, `1.` and non-strings are always refused.
- **Number text:** `decimalFromNumberText('1.25e2')` is `'125'`, for the source text of a JSON number.
  `decimalFromMinorUnits('1250', 2)` is `'12.50'`. Both are non-negative and return at most `maxDigits` (30) digits.
- **Scale:** `rescaleExact` never rounds; `roundUnits` rounds. `formatUnits` and `formatDecimal` write every place.
- **Arithmetic:** `addDecimals`, `sumDecimals`, `compareDecimals`, `midpoint` and `trimDecimal` are always exact.
- **Division:** `divideUnits` rounds to a whole number of units. `divideExact` gives null when the quotient needs
  more than `maxScale` places. `divideRounded` rounds there instead; with `keepNonZero` it adds places rather
  than turn a small amount into zero.
- **Rounding modes:** `half-up` (ties away from zero), `half-even`, `half-down` (ties toward zero), `up` (away
  from zero), `down` (toward zero), `ceiling`, `floor`.

## Errors

Text that cannot be used gives `null`. A mistake in the calling code throws `RangeError`: a zero divisor, an
unknown rounding mode, or a scale or limit that is not a whole number up to `MAX_SCALE` (1000).

## Limitations

- No currency table: you supply each currency's decimal places. `CURRENCY_CODE_PATTERN` checks only the shape
  of a code, and nothing here stops you from adding amounts in different currencies.
- No reading of display text such as `$1,299.00`, no locale formatting, percentages or allocation.

[`market-research`](https://github.com/formless63/netlibs/tree/main/packages/market-research),
[`resale-economics`](https://github.com/formless63/netlibs/tree/main/packages/resale-economics),
[`ebay-client`](https://github.com/formless63/netlibs/tree/main/packages/ebay-client) and
[`product-extract`](https://github.com/formless63/netlibs/tree/main/packages/product-extract) use this package,
each with its own grammar and rounding.
