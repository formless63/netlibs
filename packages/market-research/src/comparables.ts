import { sha256Hex } from './canonical.ts';
import { add, compare, divide, formatDecimal, midpoint, parseDecimal, trim, type Decimal } from './decimal.ts';
import { diagnostic, MarketResearchError, schemaDiagnostics, type Diagnostic } from './errors.ts';
import {
  comparableSchema,
  COMPARABLE_KINDS,
  dateOrTimeSchema,
  MATCH_QUALITIES,
  type Comparable,
  type ComparableInput,
  type ComparableKind,
  type MatchQuality,
} from './schemas.ts';

// ---------------------------------------------------------------- dates

/** Milliseconds since the epoch; a date-only value is midnight UTC. */
export function instant(value: string): number {
  return Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value);
}

// ---------------------------------------------------------------- manual entry

/** What a person types into a form. Blank strings mean "not given". */
export interface ManualComparableInput {
  kind: ComparableKind;
  market: string;
  /** Blank with `priceUnknown` for a sale whose price was not disclosed. Never read as zero. */
  price: string;
  priceUnknown?: boolean;
  priceApproximate?: boolean;
  currency: string;
  /** Blank: unknown. `"0"`: free. */
  shipping?: string;
  shippingIncluded?: boolean;
  lotSize?: string | number | null;
  condition?: string;
  variant?: string;
  observedAt?: string;
  soldAt?: string;
  url?: string;
  notes?: string;
  saleType?: Comparable['saleType'];
  evidenceIds?: string[];
  /** Defaults to `manual_` and 16 hex digits of the content's SHA-256. */
  id?: string;
}

export type ManualComparableOutcome =
  | { status: 'empty' }
  | { status: 'invalid'; diagnostics: Diagnostic[] }
  | { status: 'valid'; comparable: Comparable };

const blank = (value: string | undefined | null): boolean => value === undefined || value === null || value.trim() === '';
const orNull = (value: string | undefined): string | null => (blank(value) ? null : value!.trim());

/**
 * Builds a comparable from form input. Every text field blank (kind and
 * currency aside, which forms preselect) is `empty`, a form row left unused; a blank price is invalid unless `priceUnknown` is set; blank
 * shipping is unknown, not free.
 */
export function createManualComparable(input: ManualComparableInput): ManualComparableOutcome {
  const lotText = typeof input.lotSize === 'number' ? String(input.lotSize) : (input.lotSize ?? '');
  const typed = [
    input.market,
    input.price,
    input.shipping,
    input.url,
    input.notes,
    input.condition,
    input.variant,
    input.observedAt,
    input.soldAt,
    lotText,
  ];
  if (typed.every(blank) && !input.priceUnknown) {
    return { status: 'empty' };
  }
  const found: Diagnostic[] = [];
  const price = orNull(input.price);
  if (price === null && !input.priceUnknown) {
    found.push(diagnostic('error', 'missing_field', ['price'], 'Enter a price, or mark it unknown'));
  }
  if (price !== null && input.priceUnknown) {
    found.push(diagnostic('error', 'invalid_field', ['price'], 'A price marked unknown must be blank'));
  }
  const shipping = orNull(input.shipping);
  let lotSize: number | null = null;
  if (!blank(lotText)) {
    lotSize = /^\d+$/.test(lotText.trim()) ? Number(lotText.trim()) : Number.NaN;
    if (!Number.isSafeInteger(lotSize) || lotSize < 1) {
      found.push(diagnostic('error', 'invalid_field', ['lotSize'], 'Lot size must be a whole number of at least 1'));
    }
  }
  if (found.length > 0) return { status: 'invalid', diagnostics: found };

  const candidate: Omit<ComparableInput, 'id'> = {
    kind: input.kind,
    market: input.market.trim(),
    price,
    priceCertainty: price === null ? 'unknown' : input.priceApproximate ? 'approximate' : 'exact',
    currency: input.currency.trim().toUpperCase(),
    shipping: input.shippingIncluded
      ? { status: 'included' }
      : shipping === null
        ? { status: 'unknown' }
        : parseDecimal(shipping)?.units === 0n
          ? { status: 'free' }
          : { status: 'charged', amount: shipping },
    lotSize,
    condition: orNull(input.condition),
    variant: orNull(input.variant),
    observedAt: orNull(input.observedAt),
    soldAt: orNull(input.soldAt),
    url: orNull(input.url),
    notes: orNull(input.notes),
    saleType: input.saleType ?? null,
    evidenceIds: input.evidenceIds ?? [],
  };
  let id = input.id;
  if (id === undefined) {
    try {
      id = `manual_${sha256Hex(candidate).slice(0, 16)}`;
    } catch {
      id = 'manual';
    }
  }
  const parsed = comparableSchema.safeParse({ ...candidate, id });
  if (!parsed.success) return { status: 'invalid', diagnostics: schemaDiagnostics(parsed.error.issues) };
  return { status: 'valid', comparable: parsed.data };
}

// ---------------------------------------------------------------- duplicates

function normalizedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    const text = parsed.toString();
    return text.endsWith('/') ? text.slice(0, -1) : text;
  } catch {
    return url;
  }
}

/**
 * When two comparables describe the same observation: the same kind and
 * listing URL (and sale date, for sales), or with no URL, the same kind,
 * market, price, currency, lot size, condition and date.
 */
export function comparableFingerprint(comparable: Comparable): string {
  if (comparable.url !== null) {
    return JSON.stringify(['url', comparable.kind, normalizedUrl(comparable.url), comparable.soldAt]);
  }
  const price = comparable.price === null ? null : formatDecimal(trim(parseDecimal(comparable.price)!, 0));
  return JSON.stringify([
    'observation',
    comparable.kind,
    comparable.market.toLowerCase(),
    price,
    comparable.currency,
    comparable.lotSize,
    comparable.condition?.toLowerCase() ?? null,
    comparable.soldAt ?? comparable.observedAt,
  ]);
}

export interface DuplicateComparable {
  id: string;
  duplicateOf: string;
}

/** Keeps the first of each set of duplicates, in input order. Does not modify the input. */
export function dedupeComparables(comparables: readonly Comparable[]): {
  unique: Comparable[];
  duplicates: DuplicateComparable[];
} {
  const seen = new Map<string, string>();
  const unique: Comparable[] = [];
  const duplicates: DuplicateComparable[] = [];
  for (const comparable of comparables) {
    const fingerprint = comparableFingerprint(comparable);
    const first = seen.get(fingerprint);
    if (first === undefined) {
      seen.set(fingerprint, comparable.id);
      unique.push(comparable);
    } else duplicates.push({ id: comparable.id, duplicateOf: first });
  }
  return { unique, duplicates };
}

// ---------------------------------------------------------------- normalization

export type PriceBasis = 'unit' | 'listing';
export type PriceComponent = 'item' | 'delivered';

export type ExclusionReason =
  | 'researcher_excluded'
  | 'price_unknown'
  | 'shipping_unknown'
  | 'lot_size_unknown'
  | 'date_unknown'
  | 'filtered';

export type NormalizedPrice =
  | { ok: true; amount: string; exact: boolean }
  | { ok: false; reason: 'price_unknown' | 'shipping_unknown' | 'lot_size_unknown' };

/**
 * The comparable's price on a common footing. `unit` divides by an explicit
 * `lotSize` (rounding as described in the README, `exact: false` when it
 * rounded) and refuses an unstated one; `listing` takes the price as listed.
 * `delivered` adds charged shipping and refuses unknown shipping.
 */
export function normalizeComparablePrice(
  comparable: Comparable,
  options: { basis?: PriceBasis; price?: PriceComponent } = {},
): NormalizedPrice {
  if (comparable.price === null) return { ok: false, reason: 'price_unknown' };
  let amount = parseDecimal(comparable.price)!;
  if ((options.price ?? 'item') === 'delivered') {
    const { status, amount: shipping } = comparable.shipping;
    if (status === 'unknown') return { ok: false, reason: 'shipping_unknown' };
    if (status === 'charged' && shipping !== null) amount = add(amount, parseDecimal(shipping)!);
  }
  if ((options.basis ?? 'unit') === 'listing') return { ok: true, amount: formatDecimal(amount), exact: true };
  if (comparable.lotSize === null) return { ok: false, reason: 'lot_size_unknown' };
  const divided = divide(amount, BigInt(comparable.lotSize));
  return { ok: true, amount: formatDecimal(divided.value), exact: divided.exact };
}

// ---------------------------------------------------------------- filtering

export interface ComparableFilter {
  kinds?: readonly ComparableKind[];
  currencies?: readonly string[];
  /** Compared case-insensitively. */
  markets?: readonly string[];
  /** Compared case-insensitively. */
  conditions?: readonly string[];
  /** Keep comparables at least this good. Unrated comparables fail any minimum. */
  minMatchQuality?: MatchQuality;
  /**
   * Inclusive bounds on `soldAt` for sales (`observedAt` when that is missing)
   * and `observedAt` for everything else. A date-only `to` includes that whole
   * day (UTC). A comparable without the date is dropped once a bound is set.
   */
  from?: string;
  to?: string;
  /** Keep comparables the researcher excluded. Default false. */
  includeExcluded?: boolean;
}

const lower = (values: readonly string[] | undefined): Set<string> | null =>
  values === undefined ? null : new Set(values.map((value) => value.toLowerCase()));

/** The date a comparable is filtered and reported by. */
export function comparableDate(comparable: Comparable): string | null {
  return comparable.kind === 'sold' ? (comparable.soldAt ?? comparable.observedAt) : comparable.observedAt;
}

function filterReason(comparable: Comparable, filter: ComparableFilter): ExclusionReason | null {
  if (!comparable.included && !filter.includeExcluded) return 'researcher_excluded';
  if (filter.kinds && !filter.kinds.includes(comparable.kind)) return 'filtered';
  if (filter.currencies && !filter.currencies.includes(comparable.currency)) return 'filtered';
  const markets = lower(filter.markets);
  if (markets && !markets.has(comparable.market.toLowerCase())) return 'filtered';
  const conditions = lower(filter.conditions);
  if (conditions && !conditions.has(comparable.condition?.toLowerCase() ?? '')) return 'filtered';
  if (filter.minMatchQuality) {
    const quality = comparable.match?.quality;
    if (!quality || MATCH_QUALITIES.indexOf(quality) > MATCH_QUALITIES.indexOf(filter.minMatchQuality)) return 'filtered';
  }
  if (filter.from !== undefined || filter.to !== undefined) {
    const date = comparableDate(comparable);
    if (date === null) return 'date_unknown';
    const at = instant(date);
    if (filter.from !== undefined && at < instant(filter.from)) return 'filtered';
    if (filter.to !== undefined && at >= endOf(filter.to)) return 'filtered';
  }
  return null;
}

/** The first instant after `value`: the next midnight UTC for a date, the next millisecond for a date-time. */
function endOf(value: string): number {
  return value.length === 10 ? instant(value) + 86_400_000 : instant(value) + 1;
}

function checkFilter(filter: ComparableFilter): void {
  for (const bound of ['from', 'to'] as const) {
    const value = filter[bound];
    if (value !== undefined && !dateOrTimeSchema.safeParse(value).success) {
      throw new MarketResearchError('invalid_input', `filter.${bound} must be YYYY-MM-DD or a date-time with an offset`, [
        diagnostic('error', 'invalid_field', ['filter', bound], 'Use YYYY-MM-DD or an RFC 3339 date-time with an offset'),
      ]);
    }
  }
}

/**
 * Applies a filter, saying why each dropped comparable was dropped. Throws
 * `MarketResearchError` (`invalid_input`) for a malformed `from` or `to`.
 */
export function filterComparables(
  comparables: readonly Comparable[],
  filter: ComparableFilter = {},
): { kept: Comparable[]; excluded: { id: string; reason: ExclusionReason }[] } {
  checkFilter(filter);
  const kept: Comparable[] = [];
  const excluded: { id: string; reason: ExclusionReason }[] = [];
  for (const comparable of comparables) {
    const reason = filterReason(comparable, filter);
    if (reason === null) kept.push(comparable);
    else excluded.push({ id: comparable.id, reason });
  }
  return { kept, excluded };
}

// ---------------------------------------------------------------- summaries

/** Dimensions a summary can split by, besides kind and currency, which always split it. */
export const GROUP_DIMENSIONS = ['market', 'region', 'condition', 'variant', 'matchQuality', 'priceCertainty', 'saleType'] as const;
export type GroupDimension = (typeof GROUP_DIMENSIONS)[number];

export type SummaryWarning =
  | 'no_priced_observations'
  | 'single_observation'
  | 'small_sample'
  | 'approximate_prices'
  | 'aggregate_observations'
  | 'rounded_unit_prices'
  | 'mixed_lot_sizes'
  | 'lot_sizes_unknown';

export interface ComparableGroup {
  kind: ComparableKind;
  currency: string;
  /** Values of the requested dimensions; `null` where the comparable does not say. */
  dimensions: Partial<Record<GroupDimension, string | null>>;
  /** Comparables with a usable price; the statistics use exactly these. */
  count: number;
  /** Comparables in this group whose price is unknown, e.g. accepted offers. Never in the statistics. */
  unknownPriceCount: number;
  /** Sum of `sampleSize` over the priced comparables. */
  observations: number;
  median: string | null;
  min: string | null;
  max: string | null;
  comparableIds: string[];
  warnings: SummaryWarning[];
}

export interface SummaryOptions {
  /** Default `unit`. */
  basis?: PriceBasis;
  /** Default `item`. */
  price?: PriceComponent;
  groupBy?: readonly GroupDimension[];
  filter?: ComparableFilter;
  /** Fewer priced comparables than this in a group adds `small_sample`. Default 5. */
  minSampleSize?: number;
  /** Drop duplicate observations first. Default true. */
  dedupe?: boolean;
}

export interface ComparableSummary {
  basis: PriceBasis;
  price: PriceComponent;
  groups: ComparableGroup[];
  excluded: { id: string; reason: ExclusionReason }[];
  duplicates: DuplicateComparable[];
}

function dimensionValue(comparable: Comparable, dimension: GroupDimension): string | null {
  switch (dimension) {
    case 'matchQuality':
      return comparable.match?.quality ?? null;
    case 'market':
      return comparable.market;
    default:
      return comparable[dimension];
  }
}

interface Accumulator {
  group: ComparableGroup;
  prices: Decimal[];
  lotSizes: Set<number | null>;
  approximate: boolean;
  rounded: boolean;
}

/**
 * Exact statistics per group. A group is one kind and one currency, further
 * split by `groupBy`: no statistic ever mixes kinds or currencies. Unknown
 * prices are counted, never treated as zero. The median of an even count is the
 * exact midpoint of the middle two. Throws `MarketResearchError`
 * (`invalid_input`) for a malformed filter date.
 */
export function summarizeComparables(comparables: readonly Comparable[], options: SummaryOptions = {}): ComparableSummary {
  const basis = options.basis ?? 'unit';
  const price = options.price ?? 'item';
  const groupBy = [...new Set(options.groupBy ?? [])];
  const minSample = options.minSampleSize ?? 5;
  const deduped = options.dedupe === false ? { unique: [...comparables], duplicates: [] } : dedupeComparables(comparables);
  const { kept, excluded } = filterComparables(deduped.unique, options.filter);
  const groups = new Map<string, Accumulator>();

  for (const comparable of kept) {
    const dimensions = Object.fromEntries(groupBy.map((dimension) => [dimension, dimensionValue(comparable, dimension)]));
    const key = JSON.stringify([comparable.kind, comparable.currency, groupBy.map((dimension) => dimensions[dimension])]);
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        group: {
          kind: comparable.kind,
          currency: comparable.currency,
          dimensions,
          count: 0,
          unknownPriceCount: 0,
          observations: 0,
          median: null,
          min: null,
          max: null,
          comparableIds: [],
          warnings: [],
        },
        prices: [],
        lotSizes: new Set(),
        approximate: false,
        rounded: false,
      };
      groups.set(key, entry);
    }
    const normalized = normalizeComparablePrice(comparable, { basis, price });
    if (!normalized.ok) {
      if (normalized.reason === 'price_unknown') entry.group.unknownPriceCount += 1;
      else excluded.push({ id: comparable.id, reason: normalized.reason });
      continue;
    }
    entry.prices.push(parseDecimal(normalized.amount)!);
    entry.group.count += 1;
    entry.group.observations += comparable.sampleSize;
    entry.group.comparableIds.push(comparable.id);
    entry.lotSizes.add(comparable.lotSize);
    if (comparable.priceCertainty === 'approximate') entry.approximate = true;
    if (!normalized.exact) entry.rounded = true;
    if (comparable.sampleSize > 1) entry.group.warnings.push('aggregate_observations');
  }

  const result: ComparableGroup[] = [];
  for (const { group, prices, lotSizes, approximate, rounded } of groups.values()) {
    if (group.count === 0 && group.unknownPriceCount === 0) continue;
    const warnings = new Set(group.warnings);
    if (prices.length > 0) {
      const sorted = prices.toSorted(compare);
      const middle = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 === 1 ? sorted[middle]! : midpoint(sorted[middle - 1]!, sorted[middle]!);
      group.median = formatDecimal(median);
      group.min = formatDecimal(sorted[0]!);
      group.max = formatDecimal(sorted.at(-1)!);
    }
    if (group.count === 0) warnings.add('no_priced_observations');
    else if (group.count === 1) warnings.add('single_observation');
    if (group.count > 0 && group.count < minSample) warnings.add('small_sample');
    if (approximate) warnings.add('approximate_prices');
    if (rounded) warnings.add('rounded_unit_prices');
    if (basis === 'listing' && lotSizes.size > 1) warnings.add('mixed_lot_sizes');
    else if (basis === 'listing' && lotSizes.has(null)) warnings.add('lot_sizes_unknown');
    group.warnings = [...warnings];
    result.push(group);
  }

  const kindOrder = (kind: ComparableKind) => COMPARABLE_KINDS.indexOf(kind);
  const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  result.sort(
    (a, b) =>
      kindOrder(a.kind) - kindOrder(b.kind) ||
      byCodeUnit(a.currency, b.currency) ||
      byCodeUnit(JSON.stringify(groupBy.map((d) => a.dimensions[d])), JSON.stringify(groupBy.map((d) => b.dimensions[d]))),
  );
  return { basis, price, groups: result, excluded, duplicates: deduped.duplicates };
}
