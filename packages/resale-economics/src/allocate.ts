/**
 * Largest-remainder allocation, per-unit cost basis and landed cost.
 */
import { divide, fmt, format, pow10, rescaleExact, sum, type Maybe, type RoundingMode } from './decimal.ts';
import { Reader, throwIfIssues, type Currency, type InvalidResult, type Issue, type Quantity } from './input.ts';

/**
 * Splits `total` (units) across non-negative integer `weights` so the shares
 * sum to `total` exactly. Each share is the exact pro-rata amount rounded
 * toward zero; the leftover units go one each to the largest remainders, the
 * earlier index winning a tie. A zero weight receives zero. The sign of
 * `total` is carried on the magnitude, so a credit splits like a charge.
 * Returns null when every weight is zero.
 */
export function allocateUnits(total: bigint, weights: readonly bigint[]): bigint[] | null {
  const weightTotal = weights.reduce((a, b) => a + b, 0n);
  if (weightTotal === 0n) return null;
  const negative = total < 0n;
  const magnitude = negative ? -total : total;
  const shares: bigint[] = [];
  const remainders: { remainder: bigint; index: number }[] = [];
  let assigned = 0n;
  weights.forEach((weight, index) => {
    const numerator = magnitude * weight;
    const share = numerator / weightTotal;
    shares.push(share);
    assigned += share;
    const remainder = numerator % weightTotal;
    if (remainder > 0n) remainders.push({ remainder, index });
  });
  let leftover = magnitude - assigned;
  remainders.sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (const { index } of remainders) {
    if (leftover === 0n) break;
    shares[index]! += 1n;
    leftover -= 1n;
  }
  return negative ? shares.map((share) => -share) : shares;
}

export interface AllocateOptions {
  /** Decimal places of the shares. `total` must be representable at this scale. */
  scale: number;
}

export interface Allocation {
  /** One share per weight, each with exactly `scale` decimals; they sum to `total`. */
  shares: string[];
  /** `total` when every weight is zero (nothing is invented or spread equally), otherwise zero. */
  unallocated: string;
}

/**
 * Splits `total` across `weights` with largest-remainder rounding so the
 * shares sum to `total` exactly. Weights are non-negative decimal strings of
 * any precision; a zero weight receives nothing. Throws
 * {@link ResaleEconomicsError} for malformed arguments.
 *
 * ```ts
 * allocate('100.00', ['1', '1', '1'], { scale: 2 }).shares; // ['33.34', '33.33', '33.33']
 * allocate('-0.03', ['1', '1', '1'], { scale: 2 }).shares;  // ['-0.01', '-0.01', '-0.01']
 * ```
 */
export function allocate(total: string, weights: readonly string[], options: AllocateOptions): Allocation {
  const reader = new Reader();
  const scale = checkScale(reader, 'scale', reader.object('options', options)?.scale);
  if (!Array.isArray(weights)) reader.issue('weights', 'out_of_range', 'expected an array');
  throwIfIssues(reader);
  const totalUnits = reader.money('total', total, { signed: true, scale, absent: 'missing' });
  const parsed = weights.map((weight, index) => reader.decimal(`weights[${index}]`, weight));
  parsed.forEach((weight, index) => {
    if (weight !== null && weight.units < 0n) reader.issue(`weights[${index}]`, 'negative', 'weights must not be negative');
  });
  throwIfIssues(reader);
  const weightScale = Math.max(0, ...parsed.map((weight) => weight!.scale));
  const shares = allocateUnits(
    totalUnits!,
    parsed.map((weight) => rescaleExact(weight!, weightScale)!)
  );
  if (shares === null) return { shares: weights.map(() => format(0n, scale)), unallocated: format(totalUnits!, scale) };
  return { shares: shares.map((share) => format(share, scale)), unallocated: format(0n, scale) };
}

function checkScale(reader: Reader, path: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 18) {
    reader.issue(path, 'out_of_range', 'expected an integer from 0 to 18');
    return 0;
  }
  return value;
}

export interface CostBasisForUnitsOptions {
  /** Units of this line already consumed by earlier sales. Defaults to 0. */
  consumed?: Quantity;
  /** Decimal places of the result. */
  scale: number;
  rounding: RoundingMode;
}

/**
 * The cost basis of `units` units taken from a line of `quantity` units whose
 * total cost is `total`, after `consumed` units were already taken.
 *
 * It is `C(consumed + units) − C(consumed)` with `C(k) = round(total × k /
 * quantity)`, so the bases of every sale from one line telescope: however the
 * line is split, they add up to `total` rounded to `scale` (exactly `total`
 * when it has no more than `scale` decimals). Throws
 * {@link ResaleEconomicsError} for malformed arguments or when `consumed +
 * units` exceeds `quantity`.
 *
 * ```ts
 * // 3 units bought for 10.00, sold one at a time
 * costBasisForUnits('10.00', 3, 1, { scale: 2, rounding: 'half-even' });                // '3.33'
 * costBasisForUnits('10.00', 3, 1, { consumed: 1, scale: 2, rounding: 'half-even' });   // '3.34'
 * costBasisForUnits('10.00', 3, 1, { consumed: 2, scale: 2, rounding: 'half-even' });   // '3.33'
 * ```
 */
export function costBasisForUnits(total: string, quantity: Quantity, units: Quantity, options: CostBasisForUnitsOptions): string {
  const reader = new Reader();
  const o = reader.object('options', options);
  throwIfIssues(reader);
  const scale = checkScale(reader, 'scale', o!.scale);
  const rounding = reader.roundingMode('rounding', o!.rounding);
  const parsedTotal = reader.decimal('total', total);
  const q = reader.quantity('quantity', quantity, 1n);
  const n = reader.quantity('units', units, 0n);
  const consumed = reader.quantity('consumed', o!.consumed, 0n, 0n);
  if (q !== null && n !== null && consumed !== null && consumed + n > q) {
    reader.issue('units', 'out_of_range', 'consumed + units exceeds quantity');
  }
  throwIfIssues(reader);
  // Work at the finer of the two scales, then round once.
  const work = Math.max(scale, parsedTotal!.scale);
  const t = rescaleExact(parsedTotal!, work)!;
  const c = (k: bigint): bigint => divide(t * k, q! * pow10(work - scale), rounding!);
  return format(c(consumed! + n!) - c(consumed!), scale);
}

// ---------------------------------------------------------------- landed cost

export const ALLOCATION_BASES = ['quantity', 'cost', 'value', 'weight', 'equal', 'explicit'] as const;
/**
 * How a lot-level cost is spread across lines:
 *
 * - `quantity`: by units in the line.
 * - `cost`: by the line's own purchase cost (`unitCost × quantity` or `extendedCost`).
 * - `value`: by the line's estimated resale `value`.
 * - `weight`: by the line's physical `weight`.
 * - `equal`: the same share per line, whatever its size.
 * - `explicit`: by the line's `explicitWeight`.
 */
export type AllocationBasis = (typeof ALLOCATION_BASES)[number];

export const ACQUISITION_COST_KINDS = ['goods', 'discount', 'freight', 'tax', 'duty', 'fee', 'other'] as const;
export type AcquisitionCostKind = (typeof ACQUISITION_COST_KINDS)[number];

export interface AcquisitionLine {
  /** Unique within the acquisition. */
  id: string;
  /** Units in the line, at least 1. */
  quantity: Quantity | null;
  /** Purchase price per unit. Omit for goods priced only as part of the lot. */
  unitCost?: string | null;
  /** Purchase price of the whole line (a bundle). If `unitCost` is also given they must agree. */
  extendedCost?: string | null;
  /** Estimated resale value of the whole line, for the `value` basis. Weights take at most 12 decimals. */
  value?: string | null;
  /** Physical weight of the whole line in any one unit, for the `weight` basis. */
  weight?: string | null;
  /** Allocation weight for the `explicit` basis, at most 12 decimals (`allocate` itself takes any precision). */
  explicitWeight?: string | null;
}

export interface AcquisitionCost {
  /** Unique within the acquisition. */
  id: string;
  kind: AcquisitionCostKind;
  /** Signed: a discount or credit is negative. A `discount` must not be positive. */
  amount: string | null;
  /** True when the cost is part of the goods' cost basis; false for a period expense. */
  capitalized: boolean;
  /** Charge the cost to this line only. Omit to spread it across the lot. */
  lineId?: string;
  /** Overrides the acquisition's basis for this cost. */
  basis?: AllocationBasis;
  /** When given, must equal the acquisition's currency: nothing is converted. */
  currency?: string;
}

export interface LandedCostInput {
  currency: Currency;
  /** Rounding of the per-unit cost. Allocation itself is exact (largest remainder). */
  rounding: RoundingMode;
  /** Default basis for lot-level costs. */
  basis: AllocationBasis;
  lines: readonly AcquisitionLine[];
  costs?: readonly AcquisitionCost[];
  /**
   * Decimal places of allocated shares and line costs: the currency's exponent
   * (default) up to exponent + 12. A finer scale keeps sub-cent precision
   * through allocation; round with {@link costBasisForUnits} when a sale needs
   * a currency amount.
   */
  allocationScale?: number;
  /** Decimal places of `unitCost`. Defaults to `allocationScale + 4`. */
  unitCostScale?: number;
}

export type CostComponents = Record<AcquisitionCostKind, string | null>;

export interface LandedCostLine {
  id: string;
  quantity: string | null;
  /** Capitalized cost by kind, after allocation. `goods` includes the line's own purchase cost. */
  components: CostComponents;
  /** Total capitalized cost of the line: its cost basis. */
  landedCost: string | null;
  /** `landedCost / quantity`, rounded at `unitCostScale`. */
  unitCost: string | null;
  /** False when `unitCost` was rounded. Use {@link costBasisForUnits} for exact per-sale basis. */
  unitCostExact: boolean | null;
}

export interface CostAllocationDetail {
  costId: string;
  kind: AcquisitionCostKind;
  /** `'line'` for a cost charged to one line. */
  basis: AllocationBasis | 'line';
  amount: string | null;
  /** One share per line, in line order. */
  shares: (string | null)[];
}

export interface LandedCostFigures {
  currency: string;
  /** Scale of every amount below except `unitCost`. */
  scale: number;
  lines: LandedCostLine[];
  allocations: CostAllocationDetail[];
  totals: {
    /** Capitalized cost by kind across the lot. */
    components: CostComponents;
    /** Sum of every line's `landedCost`, exactly. */
    landed: string | null;
    /** Costs kept out of the cost basis. */
    nonCapitalized: string | null;
    /** `landed + nonCapitalized`. */
    all: string | null;
  };
}

export type LandedCostResult =
  | ({ status: 'complete' | 'incomplete'; missing: string[]; warnings: Issue[] } & LandedCostFigures)
  | InvalidResult;

/**
 * Landed cost of an acquisition: each line's purchase cost plus its share of
 * every capitalized lot cost (freight, tax, duty, discounts, lot price),
 * allocated with largest-remainder rounding so the lines sum to the lot
 * exactly. Non-capitalized costs are totalled but never allocated.
 *
 * Unknown inputs (`null`) make the dependent figures `null` and the result
 * `incomplete`; a lot cost cannot be split until every weight it needs is
 * known. Malformed input, a foreign currency, or a non-zero cost with no
 * weight to split it by makes the result `invalid`.
 */
export function landedCost(input: LandedCostInput): LandedCostResult {
  const r = new Reader();
  const i = r.object('input', input);
  if (i === null) return r.invalid();
  r.context(i.currency, i.rounding);
  const exponent = r.scale;
  const scale = i.allocationScale === undefined ? exponent : boundedScale(r, 'allocationScale', i.allocationScale, exponent, exponent + 12);
  const unitScale = i.unitCostScale === undefined ? scale + 4 : boundedScale(r, 'unitCostScale', i.unitCostScale, 0, 18);
  const defaultBasis = basisOf(r, 'basis', i.basis);
  if (!Array.isArray(i.lines) || i.lines.length === 0) {
    r.issue('lines', 'out_of_range', 'expected at least one line');
    return r.invalid();
  }
  if (i.lines.length > 100_000) {
    r.issue('lines', 'too_many_rows', 'at most 100000 lines');
    return r.invalid();
  }
  const lineObjects = r.objects('lines', i.lines);
  if (r.issues.length > 0) return r.invalid();

  const ids = new Set<string>();
  const lines = lineObjects.map(({ item: line, path }) => {
    const id = r.id(`${path}.id`, line.id, ids);
    const quantity = r.quantity(`${path}.quantity`, line.quantity, 1n);
    const unitCost = line.unitCost === undefined ? undefined : r.money(`${path}.unitCost`, line.unitCost, { scale });
    // An unknown extended cost is derived from a known unit cost rather than reported missing.
    const extendedGiven = line.extendedCost !== undefined && !(line.extendedCost === null && unitCost !== undefined);
    const extended = extendedGiven ? r.money(`${path}.extendedCost`, line.extendedCost, { scale }) : undefined;
    let goods: Maybe;
    if (unitCost === undefined && extended === undefined) goods = 0n;
    else if (unitCost === undefined) goods = extended ?? null;
    else {
      const fromUnit = unitCost === null || quantity === null ? null : unitCost * quantity;
      if (extended !== undefined && extended !== null && fromUnit !== null && extended !== fromUnit) {
        r.issue(`${path}.extendedCost`, 'conflict', `does not equal unitCost × quantity (${format(fromUnit, scale)})`);
      }
      goods = extended ?? fromUnit;
    }
    return { id, path, line, quantity, goods };
  });

  const costIds = new Set<string>();
  const costs = r.objects('costs', i.costs).map(({ item: cost, path }) => {
    const id = r.id(`${path}.id`, cost.id, costIds);
    const kind = (ACQUISITION_COST_KINDS as readonly unknown[]).includes(cost.kind)
      ? (cost.kind as AcquisitionCostKind)
      : (r.issue(`${path}.kind`, 'out_of_range', `expected one of ${ACQUISITION_COST_KINDS.join(', ')}`), 'other' as const);
    r.sameCurrency(`${path}.currency`, cost.currency);
    const amount = r.money(`${path}.amount`, cost.amount, { signed: true, scale, absent: 'missing' });
    if (kind === 'discount' && amount !== null && amount > 0n) r.issue(`${path}.amount`, 'out_of_range', 'a discount is negative');
    if (typeof cost.capitalized !== 'boolean') r.issue(`${path}.capitalized`, 'out_of_range', 'expected true or false');
    let lineIndex: number | null = null;
    if (cost.lineId !== undefined) {
      lineIndex = lines.findIndex((line) => line.id === cost.lineId);
      if (lineIndex === -1) r.issue(`${path}.lineId`, 'unknown_reference', `no line "${Reader.describe(cost.lineId)}"`);
    }
    const basis = cost.basis === undefined ? defaultBasis : basisOf(r, `${path}.basis`, cost.basis);
    return { id, kind, amount, capitalized: cost.capitalized === true, lineIndex, basis, path };
  });
  if (r.issues.length > 0) return r.invalid();

  const empty = (): Record<AcquisitionCostKind, Maybe> => ({ goods: 0n, discount: 0n, freight: 0n, tax: 0n, duty: 0n, fee: 0n, other: 0n });
  const lineComponents = lines.map((line) => ({ ...empty(), goods: line.goods }));
  const totalComponents = empty();
  totalComponents.goods = sum(...lines.map((line) => line.goods));
  let nonCapitalized: Maybe = 0n;
  const allocations: CostAllocationDetail[] = [];
  const warnings: Issue[] = [];

  for (const cost of costs) {
    if (!cost.capitalized) {
      nonCapitalized = sum(nonCapitalized, cost.amount);
      continue;
    }
    totalComponents[cost.kind] = sum(totalComponents[cost.kind], cost.amount);
    let shares: Maybe[];
    let basis: AllocationBasis | 'line';
    if (cost.lineIndex !== null && cost.lineIndex >= 0) {
      basis = 'line';
      shares = lines.map((_, index) => (index === cost.lineIndex ? cost.amount : 0n));
    } else {
      basis = cost.basis!;
      const weights = lines.map((line) => weightFor(r, line, basis as AllocationBasis, scale));
      if (cost.amount === null || weights.some((weight) => weight === null)) shares = lines.map(() => null);
      else if (cost.amount === 0n) shares = lines.map(() => 0n);
      else {
        const split = allocateUnits(cost.amount, weights as bigint[]);
        if (split === null) {
          r.issue(`${cost.path}.basis`, 'zero_weight', `every line has zero ${basis}, so ${format(cost.amount, scale)} cannot be allocated`);
          shares = lines.map(() => null);
        } else shares = split;
      }
    }
    shares.forEach((share, index) => {
      const components = lineComponents[index]!;
      components[cost.kind] = sum(components[cost.kind], share);
    });
    allocations.push({ costId: cost.id, kind: cost.kind, basis, amount: fmt(cost.amount, scale), shares: shares.map((share) => fmt(share, scale)) });
  }
  if (r.issues.length > 0) return r.invalid();

  const outLines: LandedCostLine[] = lines.map((line, index) => {
    const components = lineComponents[index]!;
    const landed = sum(...Object.values(components));
    if (landed !== null && landed < 0n) {
      warnings.push({ path: `${line.path}`, code: 'negative', message: 'credits exceed the line cost: its landed cost is negative' });
    }
    let unitCost: string | null = null;
    let exact: boolean | null = null;
    if (landed !== null && line.quantity !== null) {
      const numerator = landed * pow10(unitScale);
      const denominator = line.quantity * pow10(scale);
      unitCost = format(divide(numerator, denominator, r.rounding), unitScale);
      exact = numerator % denominator === 0n;
    }
    return {
      id: line.id,
      quantity: line.quantity === null ? null : line.quantity.toString(),
      components: formatComponents(components, scale),
      landedCost: fmt(landed, scale),
      unitCost,
      unitCostExact: exact
    };
  });
  const landed = sum(...Object.values(totalComponents));
  return {
    status: r.missing.length === 0 ? 'complete' : 'incomplete',
    missing: r.missing,
    warnings,
    currency: r.currencyCode,
    scale,
    lines: outLines,
    allocations,
    totals: {
      components: formatComponents(totalComponents, scale),
      landed: fmt(landed, scale),
      nonCapitalized: fmt(nonCapitalized, scale),
      all: fmt(sum(landed, nonCapitalized), scale)
    }
  };
}

function formatComponents(components: Record<AcquisitionCostKind, Maybe>, scale: number): CostComponents {
  return Object.fromEntries(ACQUISITION_COST_KINDS.map((kind) => [kind, fmt(components[kind], scale)])) as CostComponents;
}

function boundedScale(r: Reader, path: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    r.issue(path, 'out_of_range', `expected an integer from ${min} to ${max}`);
    return min;
  }
  return value;
}

function basisOf(r: Reader, path: string, value: unknown): AllocationBasis | null {
  if ((ALLOCATION_BASES as readonly unknown[]).includes(value)) return value as AllocationBasis;
  return r.issue(path, 'out_of_range', `expected one of ${ALLOCATION_BASES.join(', ')}`);
}

interface ReadLine {
  path: string;
  line: Record<string, unknown>;
  quantity: Maybe;
  goods: Maybe;
}

/** A line's allocation weight as an integer at a common scale, or null when unknown. */
function weightFor(r: Reader, line: ReadLine, basis: AllocationBasis, scale: number): Maybe {
  // Read at one fine scale so weights of mixed precision compare exactly.
  const fixed = (field: 'value' | 'weight' | 'explicitWeight'): Maybe =>
    r.money(`${line.path}.${field}`, line.line[field], { scale: Math.max(scale, 12), absent: 'missing' });
  switch (basis) {
    case 'quantity':
      return line.quantity;
    case 'cost':
      return line.goods !== null && line.goods < 0n ? (r.issue(`${line.path}`, 'negative', 'a negative purchase cost cannot weight an allocation'), null) : line.goods;
    case 'value':
      return fixed('value');
    case 'weight':
      return fixed('weight');
    case 'explicit':
      return fixed('explicitWeight');
    case 'equal':
      return 1n;
  }
}
