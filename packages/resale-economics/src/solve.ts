/**
 * The lowest price that reaches a profit, margin or ROI target.
 *
 * Profit is not monotonic in price: every fee and the sales tax round, so a
 * one-cent rise can lower profit by a cent, and fee minimums and maximums
 * with percentages adding up past 100 % can make it fall over long ranges.
 * A bisection can therefore stop above the lowest price. Instead:
 *
 * 1. Build the exact, unrounded profit `P*(p)` as a rational function of the
 *    price. On the domain searched (item revenue not negative) every fee is
 *    `clamp(linear, minimum, maximum)`, so `P*` is piecewise linear with at
 *    most two breakpoints per fee rule.
 * 2. Bound the rounding: per order, an order-level rule's fee is within 2
 *    smallest units of its exact value (under 1 from rounding the fee, under
 *    1 from the rounded tax in its basis, percentages being at most 100 %),
 *    and a per-unit rule's within 3 per unit (the basis share adds under 1).
 *    So `|P(p) − P*(p)| < E = orders × Σ(2 or 3 × quantity)`.
 * 3. With `H*(p) = P*(p) − target(p)`, no price with `H* < −E` can meet the
 *    target, and every price with `H* ≥ E` does. Walking the segments in
 *    order, only the prices where `H* ≥ −E` are evaluated exactly, lowest
 *    first. On a segment rising with slope `b` that band is at most `2E / b`
 *    prices wide, so the first exact hit is the lowest price, proved.
 *
 * Bands that are flat or falling for very long stretches (percentages
 * summing to about 100 %) are cut off after {@link MAX_EVALUATIONS}
 * evaluations and reported as uncertified rather than guessed.
 */
import { divide, fmt, pow10, type Decimal, type Maybe } from './decimal.ts';
import { compute, finish, readSale, type Plan, type Raw, type SaleEstimate, type SaleInput } from './estimate.ts';
import { Reader, type InvalidResult, type Issue } from './input.ts';

/** What a solved price must reach: a profit amount, or a margin or ROI percentage. */
export type PriceTarget = { profit: string } | { marginPercent: string } | { roiPercent: string };

export type PriceSolution =
  | {
      status: 'complete' | 'incomplete';
      missing: string[];
      currency: string;
      kind: 'unit' | 'bundle';
      /**
       * The lowest price, in whole smallest units of the currency, at which the
       * target is met. Null when incomplete, unreachable or not certified.
       */
      price: string | null;
      /**
       * True when `price` was found; false when no price reaches the target;
       * null when it is unknown (incomplete input, an ROI target with no
       * positive cost basis, a price beyond the search ceiling, or a band too
       * long to certify). `reason` says which.
       */
      reachable: boolean | null;
      reason: Issue | null;
      /** The full estimate at `price`. */
      estimate: SaleEstimate | null;
    }
  | InvalidResult;

/** Search ceiling: about 1.27 × 10^30 of the smallest unit. */
const SEARCH_LIMIT = 2n ** 100n;
/** Exact evaluations allowed before a band is reported as uncertified. */
const MAX_EVALUATIONS = 100_000;

// ------------------------------------------------------- rational numbers

interface Q {
  n: bigint;
  d: bigint;
}
const gcd = (a: bigint, b: bigint): bigint => {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
};
const q = (n: bigint, d = 1n): Q => {
  const sign = d < 0n ? -1n : 1n;
  const g = gcd(n, d) || 1n;
  return { n: (sign * n) / g, d: (sign * d) / g };
};
const add = (a: Q, b: Q): Q => q(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a: Q, b: Q): Q => q(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a: Q, b: Q): Q => q(a.n * b.n, a.d * b.d);
const div = (a: Q, b: Q): Q => q(a.n * b.d, a.d * b.n);
const cmp = (a: Q, b: Q): number => {
  const x = a.n * b.d - b.n * a.d;
  return x > 0n ? 1 : x < 0n ? -1 : 0;
};
const floorQ = (a: Q): bigint => divide(a.n, a.d, 'floor');
const ceilQ = (a: Q): bigint => divide(a.n, a.d, 'ceiling');
const ZERO: Q = { n: 0n, d: 1n };
const percentQ = (p: Decimal): Q => q(p.units, 100n * pow10(p.scale));

// ----------------------------------------------------------------- target

type Goal =
  | { kind: 'profit'; amount: bigint }
  | { kind: 'margin'; percent: Decimal }
  | { kind: 'roi'; percent: Decimal };

function readGoal(r: Reader, target: Record<string, unknown>): Goal | null {
  const given = ['profit', 'marginPercent', 'roiPercent'].filter((key) => target[key] !== undefined);
  if (given.length > 1) return r.issue('target', 'conflict', `give one of profit, marginPercent or roiPercent, not ${given.join(' and ')}`);
  if (target.profit !== undefined) {
    const amount = r.money('target.profit', target.profit, { signed: true });
    return amount === null ? null : { kind: 'profit', amount };
  }
  if (target.marginPercent !== undefined) {
    const percent = r.percent('target.marginPercent', target.marginPercent, { max: 100n });
    return percent === null ? null : { kind: 'margin', percent };
  }
  if (target.roiPercent !== undefined) {
    const percent = r.percent('target.roiPercent', target.roiPercent);
    return percent === null ? null : { kind: 'roi', percent };
  }
  return r.issue('target', 'out_of_range', 'expected profit, marginPercent or roiPercent');
}

function meets(goal: Goal, raw: Raw): boolean {
  const profit = raw.profit!;
  switch (goal.kind) {
    case 'profit':
      return profit >= goal.amount;
    case 'margin':
      return raw.gross! > 0n && profit * 100n * pow10(goal.percent.scale) >= goal.percent.units * raw.gross!;
    case 'roi':
      return profit * 100n * pow10(goal.percent.scale) >= goal.percent.units * raw.costBasis!;
  }
}

// ------------------------------------------------------------------ model

/** `H*(x)`: exact unrounded profit minus the target, at a rational price. */
function exactModel(plan: Plan, raw: Raw, goal: Goal): { h: (x: Q) => Q; breakpoints: (from: Q) => Q[]; band: bigint } {
  const quantity = plan.quantity!;
  const k = q(plan.priceKind === 'unit' ? quantity : 1n);
  const n = q(plan.orders!);
  const ship = q(plan.buyerShipping!);
  const fixedCosts = q(raw.selling.total! + raw.costBasis!);
  const items = (x: Q): Q => sub(mul(k, x), q(plan.discount!));
  const tax = (x: Q): Q => {
    if (plan.tax.kind === 'amount') return q(plan.tax.amount!);
    const taxable = add(plan.tax.items ? items(x) : ZERO, plan.tax.shipping ? ship : ZERO);
    return mul(percentQ(plan.tax.percent!), taxable);
  };
  const rules = plan.fees.map((rule) => {
    const mult = q(rule.per === 'unit' ? quantity : 1n);
    const linear = (x: Q): Q => {
      let basis = ZERO;
      if (rule.basis.has('items')) basis = add(basis, items(x));
      if (rule.basis.has('shipping')) basis = add(basis, ship);
      if (rule.basis.has('tax')) basis = add(basis, tax(x));
      const percentPart = rule.percent === undefined ? ZERO : div(mul(percentQ(rule.percent!), basis), mult);
      return add(percentPart, q(rule.fixed!));
    };
    const fee = (x: Q): Q => {
      let value = linear(x);
      if (rule.minimum !== undefined && cmp(value, q(rule.minimum!)) < 0) value = q(rule.minimum!);
      if (rule.maximum !== undefined && cmp(value, q(rule.maximum!)) > 0) value = q(rule.maximum!);
      return mul(mult, value);
    };
    return { rule, linear, fee };
  });
  const target = (x: Q): Q => {
    switch (goal.kind) {
      case 'profit':
        return q(goal.amount);
      case 'roi':
        return mul(percentQ(goal.percent), q(raw.costBasis!));
      case 'margin':
        return mul(percentQ(goal.percent), mul(n, add(items(x), ship)));
    }
  };
  const h = (x: Q): Q => {
    let perOrder = add(items(x), ship);
    for (const { fee } of rules) perOrder = sub(perOrder, fee(x));
    return sub(sub(mul(n, perOrder), fixedCosts), target(x));
  };
  const breakpoints = (from: Q): Q[] => {
    const points: Q[] = [];
    for (const { rule, linear } of rules) {
      const beta = linear(ZERO);
      const alpha = sub(linear(q(1n)), beta);
      if (cmp(alpha, ZERO) <= 0) continue;
      for (const bound of [rule.minimum, rule.maximum]) {
        if (typeof bound === 'bigint') points.push(div(sub(q(bound), beta), alpha));
      }
    }
    return points
      .filter((point) => cmp(point, from) > 0)
      .sort(cmp)
      .filter((point, index, all) => index === 0 || cmp(point, all[index - 1]!) !== 0);
  };
  let perOrderBand = 0n;
  for (const { rule } of rules) perOrderBand += rule.per === 'unit' ? 3n * quantity : 2n;
  return { h, breakpoints, band: perOrderBand * plan.orders! };
}

// ------------------------------------------------------------------ solve

/**
 * The lowest price (per unit, or per bundle when the input uses
 * `bundlePrice`) at which the plan reaches `target`, everything else held as
 * given. The input's own price is ignored, even if malformed, and may be `null`.
 *
 * Prices where the discount would exceed the item price are not searched.
 * The result is the true lowest price on the currency's grid: at `price` the
 * target is met, and at no lower price is it met.
 */
export function targetPrice(input: SaleInput, target: PriceTarget): PriceSolution {
  const r = new Reader();
  const object = r.object('input', input);
  const targetObject = r.object('target', target);
  if (object === null || targetObject === null) return r.invalid();
  const plan = readSale(object, r, true);
  const goal = readGoal(r, targetObject);
  if (r.issues.length > 0) return r.invalid();
  const answer = (price: Maybe, reachable: boolean | null, reason: Issue | null): PriceSolution => ({
    status: r.missing.length === 0 ? 'complete' : 'incomplete',
    missing: r.missing,
    currency: r.currencyCode,
    kind: plan.priceKind,
    price: fmt(price, plan.scale),
    reachable,
    reason,
    estimate: price === null ? null : finish(plan, compute(plan, price))
  });
  const raw0 = compute(plan, 0n);
  if (goal === null || raw0.profit === null || plan.discount === null) {
    return answer(null, null, { path: 'input', code: 'out_of_range', message: 'the price cannot be solved until the missing inputs are known' });
  }
  if (goal.kind === 'roi' && raw0.costBasis! <= 0n) {
    return answer(null, null, { path: 'target.roiPercent', code: 'out_of_range', message: 'ROI is undefined when the cost basis is zero or negative' });
  }

  // Domain: item revenue not negative (and, for a margin, gross revenue positive).
  const k = plan.priceKind === 'unit' ? plan.quantity! : 1n;
  let start = divide(plan.discount, k, 'ceiling');
  if (goal.kind === 'margin') {
    const positive = divide(plan.discount - plan.buyerShipping!, k, 'floor') + 1n;
    if (positive > start) start = positive;
  }
  if (start < 0n) start = 0n;

  const model = exactModel(plan, raw0, goal);
  const negativeBand = q(-model.band);
  const boundaries = [q(start), ...model.breakpoints(q(start))];
  let evaluations = 0;
  for (let index = 0; index < boundaries.length; index += 1) {
    const from = boundaries[index]!;
    const to = boundaries[index + 1];
    const lo = ceilQ(from);
    const hi = to === undefined ? null : ceilQ(to) - 1n;
    if (hi !== null && hi < lo) continue;
    const h0 = model.h(from);
    const slope = to === undefined ? sub(model.h(add(from, q(1n))), h0) : div(sub(model.h(to), h0), sub(to, from));
    // Integer prices on this segment where H* ≥ −E.
    let first = lo;
    let last = hi;
    const sign = cmp(slope, ZERO);
    if (sign > 0) {
      const crossing = ceilQ(add(from, div(sub(negativeBand, h0), slope)));
      if (crossing > first) first = crossing;
    } else if (sign === 0) {
      if (cmp(h0, negativeBand) < 0) continue;
    } else {
      const crossing = floorQ(add(from, div(sub(negativeBand, h0), slope)));
      if (last === null || crossing < last) last = crossing;
    }
    for (let price = first; last === null || price <= last; price += 1n) {
      if (price > SEARCH_LIMIT) {
        return answer(null, null, { path: 'target', code: 'out_of_range', message: 'the price would exceed the search ceiling of 2^100 smallest units' });
      }
      if (evaluations++ >= MAX_EVALUATIONS) {
        return answer(null, null, {
          path: 'target',
          code: 'not_certified',
          message: `the lowest price could not be certified within ${MAX_EVALUATIONS} evaluations`
        });
      }
      if (meets(goal, compute(plan, price))) return answer(price, true, null);
    }
  }
  return answer(null, false, { path: 'target', code: 'out_of_range', message: 'no price reaches the target' });
}

/** The lowest price at which profit is zero or more. See {@link targetPrice}. */
export function breakEvenPrice(input: SaleInput): PriceSolution {
  return targetPrice(input, { profit: '0' });
}
