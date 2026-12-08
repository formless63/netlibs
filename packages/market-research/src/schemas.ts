import { z } from 'zod';
import { isWellFormed, isWellFormedDeep } from './canonical.ts';
import { compare, DECIMAL_PATTERN, parseDecimal } from './decimal.ts';

/** Format markers and versions. A document with any other value is refused, never reinterpreted. */
export const PACKET_FORMAT = 'market-research.packet';
export const RESULT_FORMAT = 'market-research.result';
export const SCHEMA_VERSION = '2.0';

const CONTROL = /[\u0000-\u001f\u007f]/;
const UNPAIRED = 'Must not contain unpaired surrogate characters';
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !CONTROL.test(value), 'Must not contain control characters')
    .refine(isWellFormed, UNPAIRED);
const longText = (max: number) => z.string().trim().min(1).max(max).refine(isWellFormed, UNPAIRED);
/** Any JSON value whose strings and keys are well-formed UTF-16. */
const json = () => z.json().refine(isWellFormedDeep, UNPAIRED);
const optionalText = (max: number) => longText(max).nullable().default(null);

/** An identifier local to one document (task, evidence, fact, claim, comparable). */
export const localIdSchema = text(200);
/** An RFC 3339 date-time with an offset. */
export const timestampSchema = z.iso.datetime({ offset: true });
const timestamp = timestampSchema;
/** A calendar date (`2026-03-04`) or a date-time with an offset. Date-only values count as midnight UTC when compared. */
export const dateOrTimeSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const httpUrl = z.url({ protocol: /^https?$/, error: 'Use an http or https URL' }).max(4000).refine(isWellFormed, UNPAIRED);
/** A non-negative decimal string such as `"1234.50"`: no sign, exponent, grouping or leading zeros. */
export const moneySchema = z.string().regex(DECIMAL_PATTERN, 'Use a non-negative decimal string such as "12.50"');
/** An ISO 4217 currency code in capitals. */
export const currencySchema = z.string().regex(/^[A-Z]{3}$/, 'Use an ISO 4217 code in capitals, such as "USD"');
const confidence = z.number().min(0).max(1).nullable().default(null);
const ids = z.array(localIdSchema).default(() => []);
const key = text(200);

/**
 * A namespaced reference to something in the caller's own system, such as
 * `{ namespace: 'inventory', id: 'item-42' }`. Two references are the same
 * when both fields are equal.
 */
export const entityRefSchema = z.strictObject({
  namespace: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/, 'Use a lowercase namespace such as "inventory"'),
  id: text(300),
});

// ---------------------------------------------------------------- packets

/** Something the requester already knows, and where it came from. Not a research finding. */
export const knownFactSchema = z.strictObject({
  key,
  value: json(),
  observedAt: dateOrTimeSchema.nullable().default(null),
  source: z.strictObject({ label: text(300), url: httpUrl.nullable().default(null) }),
});

export const RESEARCH_SECTIONS = ['facts', 'claims', 'comparables', 'estimates', 'demand', 'liquidity', 'risks'] as const;
export type ResearchSection = (typeof RESEARCH_SECTIONS)[number];

export const COMPARABLE_KINDS = ['sold', 'asking', 'retail', 'estimate'] as const;
export type ComparableKind = (typeof COMPARABLE_KINDS)[number];

export const researchConstraintsSchema = z.strictObject({
  /** Currencies the requester can use. Others are reported, not converted. */
  currencies: z.array(currencySchema).default(() => []),
  markets: z.array(text(120)).default(() => []),
  comparableKinds: z.array(z.enum(COMPARABLE_KINDS)).default(() => []),
  conditions: z.array(text(120)).default(() => []),
  /** Ignore evidence older than this date. */
  since: dateOrTimeSchema.nullable().default(null),
});

const noConstraints = () => ({ currencies: [], markets: [], comparableKinds: [], conditions: [], since: null });

export const researchTaskSchema = z.strictObject({
  id: localIdSchema,
  subject: entityRefSchema,
  related: z
    .array(z.strictObject({ role: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), ref: entityRefSchema }))
    .default(() => []),
  title: text(300),
  description: optionalText(4000),
  questions: z.array(longText(2000)).default(() => []),
  requested: z.array(z.enum(RESEARCH_SECTIONS)).default(() => [...RESEARCH_SECTIONS]),
  constraints: researchConstraintsSchema.default(noConstraints),
  knownFacts: z.array(knownFactSchema).default(() => []),
});

export const MAX_TASKS_PER_PACKET = 1000;

export const researchPacketSchema = z.strictObject({
  format: z.literal(PACKET_FORMAT),
  version: z.literal(SCHEMA_VERSION),
  /** `mrp_` and 128 bits of the SHA-256 of the packet's identity (see README). */
  id: z.string().regex(/^mrp_[0-9a-f]{32}$/),
  /** `sha256:` and the SHA-256 of everything except `id`, `contentHash` and `createdAt`. */
  contentHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  createdAt: timestamp,
  title: optionalText(300),
  instructions: optionalText(20_000),
  metadata: z.record(text(100), z.string().max(1000).refine(isWellFormed, UNPAIRED)).default(() => ({})),
  tasks: z.array(researchTaskSchema).min(1).max(MAX_TASKS_PER_PACKET),
});

// ---------------------------------------------------------------- results

export const EVIDENCE_KINDS = ['web_page', 'document', 'image', 'dataset', 'communication', 'researcher_note', 'other'] as const;

/**
 * A source the researcher consulted. Facts cite evidence; a `researcher_note`
 * is not a source and cannot support a fact on its own.
 */
export const evidenceSchema = z.strictObject({
  id: localIdSchema,
  kind: z.enum(EVIDENCE_KINDS),
  title: optionalText(500),
  url: httpUrl.nullable().default(null),
  /** Where inside the source: a page number, an archive path, a timestamp. */
  locator: optionalText(500),
  /** When the researcher retrieved it. `null` means not recorded (a warning). */
  retrievedAt: dateOrTimeSchema.nullable(),
  publishedAt: dateOrTimeSchema.nullable().default(null),
  excerpt: optionalText(4000),
  /** SHA-256 of a retained copy, if one was kept. */
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().default(null),
  access: z.enum(['public', 'login_required', 'paywalled', 'private', 'unknown']).default('unknown'),
  retention: z
    .strictObject({
      policy: z.enum(['none', 'link_only', 'excerpt', 'snapshot']),
      until: z.iso.date().nullable().default(null),
    })
    .nullable()
    .default(null),
  usage: z
    .strictObject({
      restriction: z.enum(['none', 'attribution_required', 'internal_only', 'no_redistribution', 'no_storage', 'other']),
      license: optionalText(200),
      attribution: optionalText(500),
      notes: optionalText(1000),
    })
    .nullable()
    .default(null),
});

/** What a cited source says. Must cite evidence; carries no confidence because it is not an opinion. */
export const observedFactSchema = z.strictObject({
  id: localIdSchema,
  key,
  value: json(),
  evidenceIds: z.array(localIdSchema).min(1, 'A fact must cite at least one evidence id'),
  observedAt: dateOrTimeSchema.nullable().default(null),
  quote: optionalText(2000),
});

/** What the researcher concludes, how sure they are, and what it rests on. */
export const researchClaimSchema = z.strictObject({
  id: localIdSchema,
  key,
  value: json(),
  confidence,
  basis: z
    .strictObject({ evidenceIds: ids, factIds: ids, comparableIds: ids })
    .default(() => ({ evidenceIds: [], factIds: [], comparableIds: [] })),
  uncertainty: optionalText(2000),
});

const shippingSchema = z
  .strictObject({
    /** `included`: the price already includes delivery. `free`: no charge. `charged`: `amount` on top. */
    status: z.enum(['unknown', 'included', 'free', 'charged']),
    amount: moneySchema.nullable().default(null),
  })
  .refine((value) => (value.status === 'charged') === (value.amount !== null), {
    message: 'Give an amount exactly when shipping is charged',
    path: ['amount'],
  });

export const MATCH_QUALITIES = ['exact', 'close', 'similar', 'weak'] as const;
export type MatchQuality = (typeof MATCH_QUALITIES)[number];

/**
 * One market observation. `sold` is a completed sale; `asking` an active
 * listing's asking price; `retail` a new-item retail offer; `estimate` a
 * third-party valuation or price guide. A sold price that was not disclosed
 * (an accepted best offer, say) is `price: null` with `priceCertainty: "unknown"`, never zero.
 */
export const comparableSchema = z
  .strictObject({
    id: localIdSchema,
    kind: z.enum(COMPARABLE_KINDS),
    title: optionalText(500),
    /** Where it was observed: a marketplace, shop, auction house or guide. */
    market: text(120),
    region: optionalText(120),
    saleType: z.enum(['fixed_price', 'auction', 'best_offer', 'negotiated', 'other']).nullable().default(null),
    price: moneySchema.nullable(),
    priceCertainty: z.enum(['exact', 'approximate', 'unknown']),
    currency: currencySchema,
    shipping: shippingSchema.default(() => ({ status: 'unknown' as const, amount: null })),
    /** Units the price covers. `null`: not stated, so no per-unit price is derived. */
    lotSize: z.number().int().min(1).max(1_000_000).nullable().default(null),
    /** Observations this row stands for (an aggregate such as "median of 12 sales"). */
    sampleSize: z.number().int().min(1).max(1_000_000_000).default(1),
    sampleWindow: optionalText(160),
    condition: optionalText(120),
    variant: optionalText(200),
    observedAt: dateOrTimeSchema.nullable().default(null),
    soldAt: dateOrTimeSchema.nullable().default(null),
    url: httpUrl.nullable().default(null),
    evidenceIds: ids,
    match: z
      .strictObject({
        quality: z.enum(MATCH_QUALITIES),
        reasons: z.array(longText(500)).default(() => []),
        differences: z.array(longText(500)).default(() => []),
      })
      .nullable()
      .default(null),
    /** The researcher's call on whether this belongs in the analysis. */
    included: z.boolean().default(true),
    exclusionReason: optionalText(1000),
    notes: optionalText(4000),
  })
  .superRefine((value, context) => {
    if ((value.priceCertainty === 'unknown') !== (value.price === null)) {
      context.addIssue({ code: 'custom', path: ['price'], message: 'price is null exactly when priceCertainty is "unknown"' });
    }
    if (value.soldAt !== null && value.kind !== 'sold') {
      context.addIssue({ code: 'custom', path: ['soldAt'], message: 'Only a sold comparable has a sale date' });
    }
    if (!value.included && value.exclusionReason === null) {
      context.addIssue({ code: 'custom', path: ['exclusionReason'], message: 'Say why a comparable is excluded' });
    }
  });

const estimateBase = {
  currency: currencySchema,
  low: moneySchema.nullable().default(null),
  mid: moneySchema.nullable().default(null),
  high: moneySchema.nullable().default(null),
};

/** The researcher's own price estimate, with the evidence behind it. */
export const marketEstimateSchema = z
  .strictObject({
    id: localIdSchema,
    kind: z.enum(['market_value', 'expected_sale_price', 'asking_price', 'replacement_cost', 'other']),
    ...estimateBase,
    basis: z.enum(['unit', 'lot']).default('unit'),
    lotSize: z.number().int().min(1).nullable().default(null),
    condition: optionalText(120),
    confidence,
    rationale: optionalText(4000),
    evidenceIds: ids,
    comparableIds: ids,
  })
  .superRefine((value, context) => {
    if (value.low === null && value.mid === null && value.high === null) {
      context.addIssue({ code: 'custom', path: ['mid'], message: 'Give at least one of low, mid and high' });
    }
    const points = [value.low, value.mid, value.high].flatMap((point) => {
      const parsed = point === null ? null : parseDecimal(point);
      return parsed ? [parsed] : [];
    });
    if (points.some((point, index) => index > 0 && compare(points[index - 1]!, point) > 0)) {
      context.addIssue({ code: 'custom', path: ['high'], message: 'low, mid and high must not decrease' });
    }
    if (value.basis === 'lot' && value.lotSize === null) {
      context.addIssue({ code: 'custom', path: ['lotSize'], message: 'A lot estimate needs lotSize' });
    }
  });

export const ASSESSMENT_LEVELS = ['very_low', 'low', 'moderate', 'high', 'very_high', 'unknown'] as const;
const assessment = {
  level: z.enum(ASSESSMENT_LEVELS),
  rationale: optionalText(4000),
  confidence,
  evidenceIds: ids,
  comparableIds: ids,
};
export const demandAssessmentSchema = z.strictObject(assessment);
export const liquidityAssessmentSchema = z.strictObject({
  ...assessment,
  /** Typical days to sell, if the researcher can say. */
  daysToSell: z
    .strictObject({ low: z.number().int().min(0), high: z.number().int().min(0) })
    .refine((value) => value.low <= value.high, 'low must not exceed high')
    .nullable()
    .default(null),
});

export const researchRiskSchema = z.strictObject({
  description: longText(2000),
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  category: optionalText(120),
  evidenceIds: ids,
});

export const RECORD_STATUSES = ['complete', 'partial', 'not_found', 'failed'] as const;

export const researchResultRecordSchema = z.strictObject({
  taskId: localIdSchema,
  subject: entityRefSchema,
  /** `not_found`: the researcher looked and found nothing. `failed`: they could not do the research. */
  status: z.enum(RECORD_STATUSES),
  summary: optionalText(8000),
  confidence,
  facts: z.array(observedFactSchema).default(() => []),
  claims: z.array(researchClaimSchema).default(() => []),
  comparables: z.array(comparableSchema).default(() => []),
  estimates: z.array(marketEstimateSchema).default(() => []),
  demand: demandAssessmentSchema.nullable().default(null),
  liquidity: liquidityAssessmentSchema.nullable().default(null),
  risks: z.array(researchRiskSchema).default(() => []),
  /** Questions the researcher could not settle. */
  unresolved: z.array(z.strictObject({ question: longText(2000), reason: optionalText(2000) })).default(() => []),
  /** Problems the researcher reports about their own work. */
  issues: z.array(z.strictObject({ code: text(100), message: longText(2000) })).default(() => []),
});

export const packetReferenceSchema = z.strictObject({
  id: researchPacketSchema.shape.id,
  contentHash: researchPacketSchema.shape.contentHash,
});

export const researchResultSchema = z.strictObject({
  format: z.literal(RESULT_FORMAT),
  version: z.literal(SCHEMA_VERSION),
  /** The packet this answers, copied unchanged from it. */
  packet: packetReferenceSchema,
  /** Chosen by the researcher; a resubmission of the same work keeps it. */
  resultId: localIdSchema,
  completedAt: timestamp,
  producedBy: z
    .strictObject({ kind: z.enum(['person', 'agent', 'service', 'mixed']), label: optionalText(200) })
    .nullable()
    .default(null),
  evidence: z.array(evidenceSchema).default(() => []),
  records: z.array(researchResultRecordSchema).min(1),
});

export type EntityRef = z.output<typeof entityRefSchema>;
export type KnownFact = z.output<typeof knownFactSchema>;
export type ResearchConstraints = z.output<typeof researchConstraintsSchema>;
export type ResearchTask = z.output<typeof researchTaskSchema>;
export type ResearchTaskInput = z.input<typeof researchTaskSchema>;
export type ResearchPacket = z.output<typeof researchPacketSchema>;
export type Evidence = z.output<typeof evidenceSchema>;
export type EvidenceInput = z.input<typeof evidenceSchema>;
export type ObservedFact = z.output<typeof observedFactSchema>;
export type ResearchClaim = z.output<typeof researchClaimSchema>;
export type Comparable = z.output<typeof comparableSchema>;
export type ComparableInput = z.input<typeof comparableSchema>;
export type MarketEstimate = z.output<typeof marketEstimateSchema>;
export type DemandAssessment = z.output<typeof demandAssessmentSchema>;
export type LiquidityAssessment = z.output<typeof liquidityAssessmentSchema>;
export type ResearchRisk = z.output<typeof researchRiskSchema>;
export type ResearchResultRecord = z.output<typeof researchResultRecordSchema>;
export type ResearchResultRecordInput = z.input<typeof researchResultRecordSchema>;
export type PacketReference = z.output<typeof packetReferenceSchema>;
export type ResearchResult = z.output<typeof researchResultSchema>;
export type ResearchResultInput = z.input<typeof researchResultSchema>;

const jsonSchemaOptions = { target: 'draft-2020-12', io: 'input' } as const;

/** JSON Schema (draft 2020-12) for a result, for agents and other tools. A fresh object each call. */
export function researchResultJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(researchResultSchema, jsonSchemaOptions) as Record<string, unknown>;
}

/** JSON Schema (draft 2020-12) for a packet. A fresh object each call. */
export function researchPacketJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(researchPacketSchema, jsonSchemaOptions) as Record<string, unknown>;
}

/** JSON Schema (draft 2020-12) for one comparable, e.g. for a manual-entry form. A fresh object each call. */
export function comparableJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(comparableSchema, jsonSchemaOptions) as Record<string, unknown>;
}

export function sameRef(a: EntityRef, b: EntityRef): boolean {
  return a.namespace === b.namespace && a.id === b.id;
}

/** A string key for maps; the separator cannot occur in a namespace. */
export function refKey(ref: EntityRef): string {
  return `${ref.namespace}\u0000${ref.id}`;
}
