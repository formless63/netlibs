/**
 * Conversion from the original research packet format (version 1.0) to
 * version 2.0. See "Migrating from v1" in the README for the v1 shape.
 */
import { z } from 'zod';
import { isWellFormed, isWellFormedDeep } from './canonical.ts';
import { DECIMAL_PATTERN } from './decimal.ts';
import { diagnostic, MarketResearchError, schemaDiagnostics, type Diagnostic } from './errors.ts';
import { DEFAULT_MAX_INPUT_LENGTH, isRecord, readJsonInput } from './json-input.ts';
import { createResearchPacket, type ParseOptions, type ParseOutcome, type TaskInput } from './packet.ts';
import {
  RESULT_FORMAT,
  researchResultSchema,
  SCHEMA_VERSION,
  sameRef,
  type EntityRef,
  type ResearchPacket,
  type ResearchResult,
  type ResearchResultInput,
  type ResearchResultRecordInput,
} from './schemas.ts';

const UNPAIRED = 'Must not contain unpaired surrogate characters';
const v1Text = z.string().trim().min(1).refine(isWellFormed, UNPAIRED);
const v1Json = z.json().refine(isWellFormedDeep, UNPAIRED);
const v1Time = z.iso.datetime({ offset: true });
/** A v1 reference: `entityType` plus exactly one other string property ending in `Id`. */
const v1Reference = z
  .looseObject({ entityType: v1Text })
  .transform((value, context) => {
    const keys = Object.keys(value).filter((key) => key !== 'entityType');
    const idKey = keys.length === 1 && keys[0]!.endsWith('Id') ? keys[0]! : null;
    const id = idKey === null ? undefined : value[idKey];
    if (typeof id !== 'string' || id.trim() === '' || !isWellFormed(id) || !isWellFormed(value.entityType)) {
      context.addIssue({ code: 'custom', message: 'A v1 reference has entityType and one non-empty "…Id" string' });
      return z.NEVER;
    }
    return { entityType: value.entityType, id: id.trim() };
  });

const v1Packet = z.object({
  packetVersion: z.literal('1.0'),
  promptVersion: v1Text,
  schemaVersion: z.literal('1.0'),
  packetId: v1Text,
  createdAt: v1Time,
  records: z
    .array(
      z.object({
        reference: v1Reference,
        product: v1Reference.optional(),
        variant: v1Reference.optional(),
        listing: v1Reference.optional(),
        sourceFacts: z.array(
          z.object({
            key: v1Text,
            value: v1Json,
            observedAt: v1Time,
            sourceUrl: z.url().optional(),
            evidenceId: v1Text.optional(),
          }),
        ),
      }),
    )
    .min(1),
});

const v1Number = z.number().finite().nonnegative();
const v1Ids = z.array(v1Text).default([]);
const v1Result = z.object({
  resultVersion: z.literal('1.0'),
  packetVersion: z.literal('1.0'),
  schemaVersion: z.literal('1.0'),
  promptVersion: v1Text,
  packetId: v1Text,
  resultId: v1Text,
  completedAt: v1Time,
  records: z
    .array(
      z.object({
        reference: v1Reference,
        status: z.enum(['valid', 'partial', 'invalid']),
        claims: z.array(
          z.object({ field: v1Text, value: v1Json, confidence: z.number().min(0).max(1).optional(), citationIds: v1Ids }),
        ),
        marketEstimates: z.array(
          z.object({
            estimateType: z.enum(['market_value', 'sale_price', 'demand', 'liquidity']),
            amount: v1Number.optional(),
            currency: z.string().trim().length(3).optional(),
            low: v1Number.optional(),
            high: v1Number.optional(),
            confidence: z.number().min(0).max(1).optional(),
            citationIds: v1Ids,
          }),
        ),
        comparables: z
          .array(
            z.object({
              comparableId: v1Text,
              channel: v1Text,
              evidenceType: z.enum(['active_asking', 'completed_sale', 'retail_offer']),
              price: v1Number,
              shipping: v1Number.optional(),
              currency: z.string().trim().length(3),
              condition: v1Text.optional(),
              observedAt: v1Time.optional(),
              soldAt: v1Time.optional(),
              sampleSize: z.number().int().positive().optional(),
              sampleWindow: v1Text.optional(),
              url: z.url().optional(),
              citationId: v1Text.optional(),
              notes: z.string().trim().optional(),
            }),
          )
          .optional(),
        risks: z.array(z.object({ description: v1Text, severity: z.enum(['low', 'medium', 'high', 'critical']), citationIds: v1Ids })),
        citations: z.array(
          z.object({ citationId: v1Text, title: v1Text.optional(), url: z.url(), retrievedAt: v1Time.optional(), excerpt: v1Text.optional() }),
        ),
        diagnostics: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), code: v1Text, message: v1Text })),
      }),
    )
    .min(1),
});

export interface LegacyOptions extends ParseOptions {
  /** Maps a v1 `entityType` to a v2 namespace. Default: the entity type, lowercased. */
  namespaceFor?: (entityType: string) => string;
}

function refFrom(legacy: { entityType: string; id: string }, options: LegacyOptions): EntityRef {
  return { namespace: (options.namespaceFor ?? ((type) => type.toLowerCase()))(legacy.entityType), id: legacy.id };
}

/**
 * Converts a v1 packet to v2. The v2 packet gets a new id and content hash; the
 * v1 `packetId` is kept in `metadata.legacyPacketId`, and `createdAt` is kept.
 * Each v1 record becomes a task whose subject is its `reference`; `product`,
 * `variant` and `listing` become related references with those roles, and
 * source facts become known facts. Never throws.
 */
export function upgradeLegacyPacket(input: unknown, options: LegacyOptions = {}): ParseOutcome<ResearchPacket> {
  const read = readJsonInput(input, options.maxInputLength ?? DEFAULT_MAX_INPUT_LENGTH);
  if (!read.ok) return { ok: false, diagnostics: [read.diagnostic] };
  const parsed = v1Packet.safeParse(read.value);
  if (!parsed.success) return { ok: false, diagnostics: schemaDiagnostics(parsed.error.issues) };
  const legacy = parsed.data;
  const tasks: TaskInput[] = legacy.records.map((record) => {
    const subject = refFrom(record.reference, options);
    const titleFact = record.sourceFacts.find((fact) => /(^|\.)title$/.test(fact.key) && typeof fact.value === 'string');
    const related = (['product', 'variant', 'listing'] as const).flatMap((role) => {
      const ref = record[role];
      return ref ? [{ role, ref: refFrom(ref, options) }] : [];
    });
    return {
      subject,
      related,
      title: typeof titleFact?.value === 'string' && titleFact.value.trim() !== '' ? titleFact.value.trim().slice(0, 300) : `${subject.namespace} ${subject.id}`.slice(0, 300),
      knownFacts: record.sourceFacts.map((fact) => ({
        key: fact.key,
        value: fact.value,
        observedAt: fact.observedAt,
        source: {
          label: fact.evidenceId ? `Legacy evidence ${fact.evidenceId}`.slice(0, 300) : 'Legacy packet source fact',
          url: fact.sourceUrl && /^https?:/i.test(fact.sourceUrl) ? fact.sourceUrl : null,
        },
      })),
    };
  });
  try {
    const packet = createResearchPacket({ tasks, createdAt: legacy.createdAt, metadata: { legacyPacketId: legacy.packetId } });
    return { ok: true, value: packet, diagnostics: [] };
  } catch (error) {
    if (error instanceof MarketResearchError) return { ok: false, diagnostics: error.diagnostics };
    throw error;
  }
}

/** A v1 number as a v2 decimal string, or null when it cannot be written exactly. */
function decimalFrom(value: number): string | null {
  const text = String(value);
  return DECIMAL_PATTERN.test(text) ? text : null;
}

/**
 * Converts a v1 result to v2, against the v2 packet made by
 * `upgradeLegacyPacket` from the same v1 packet (pass the same options).
 * Citations become evidence, demand and liquidity estimates become claims
 * (`legacy.demand`, `legacy.liquidity`) because v1 gave no level, numeric
 * prices become decimal strings, and shipping that was not given becomes
 * unknown. Never throws for bad input.
 */
export function upgradeLegacyResult(
  input: unknown,
  packet: ResearchPacket,
  options: LegacyOptions = {},
): ParseOutcome<ResearchResult> {
  const read = readJsonInput(input, options.maxInputLength ?? DEFAULT_MAX_INPUT_LENGTH);
  if (!read.ok) return { ok: false, diagnostics: [read.diagnostic] };
  const parsed = v1Result.safeParse(read.value);
  if (!parsed.success) return { ok: false, diagnostics: schemaDiagnostics(parsed.error.issues) };
  const legacy = parsed.data;
  const diagnostics: Diagnostic[] = [];
  if (packet.metadata.legacyPacketId !== legacy.packetId) {
    return {
      ok: false,
      diagnostics: [diagnostic('error', 'packet_mismatch', ['packetId'], 'The result answers a different v1 packet')],
    };
  }

  const evidence = new Map<string, NonNullable<ResearchResultInput['evidence']>[number]>();
  const records: ResearchResultRecordInput[] = [];
  legacy.records.forEach((record, index) => {
    const subject = refFrom(record.reference, options);
    const task = packet.tasks.find((candidate) => sameRef(candidate.subject, subject));
    if (!task) {
      diagnostics.push(diagnostic('warning', 'unknown_reference', ['records', index, 'reference'], 'Not in the packet; record dropped'));
      return;
    }
    // Citation ids are per record in v1; keep them unless another record used the same id for another source.
    const rename = new Map<string, string>();
    for (const citation of record.citations) {
      const entry = {
        id: citation.citationId,
        kind: 'web_page' as const,
        title: citation.title ?? null,
        url: /^https?:/i.test(citation.url) ? citation.url : null,
        locator: /^https?:/i.test(citation.url) ? null : citation.url.slice(0, 500),
        retrievedAt: citation.retrievedAt ?? null,
        excerpt: citation.excerpt ?? null,
      };
      const existing = evidence.get(entry.id);
      if (existing && JSON.stringify(existing) !== JSON.stringify(entry)) {
        const id = `r${index}-${entry.id}`;
        rename.set(entry.id, id);
        evidence.set(id, { ...entry, id });
      } else evidence.set(entry.id, entry);
    }
    const cite = (ids: readonly string[]) => ids.map((id) => rename.get(id) ?? id);
    const claims: NonNullable<ResearchResultRecordInput['claims']> = record.claims.map((claim, at) => ({
      id: `claim-${at + 1}`,
      key: claim.field,
      value: claim.value,
      confidence: claim.confidence ?? null,
      basis: { evidenceIds: cite(claim.citationIds), factIds: [], comparableIds: [] },
    }));
    const estimates: NonNullable<ResearchResultRecordInput['estimates']> = [];
    record.marketEstimates.forEach((estimate, at) => {
      const path = ['records', index, 'marketEstimates', at];
      const amounts = { mid: estimate.amount, low: estimate.low, high: estimate.high };
      const values = Object.fromEntries(
        Object.entries(amounts).map(([key, amount]) => [key, amount === undefined ? null : decimalFrom(amount)]),
      ) as Record<'mid' | 'low' | 'high', string | null>;
      const priced = estimate.estimateType === 'market_value' || estimate.estimateType === 'sale_price';
      if (priced && estimate.currency && Object.values(values).some((value) => value !== null)) {
        estimates.push({
          id: `estimate-${at + 1}`,
          kind: estimate.estimateType === 'market_value' ? 'market_value' : 'expected_sale_price',
          currency: estimate.currency.toUpperCase(),
          ...values,
          confidence: estimate.confidence ?? null,
          evidenceIds: cite(estimate.citationIds),
        });
        return;
      }
      if (priced) diagnostics.push(diagnostic('warning', 'estimate_kept_as_claim', path, 'No currency or usable amount; kept as a claim'));
      claims.push({
        id: `claim-estimate-${at + 1}`,
        key: `legacy.${estimate.estimateType}`,
        value: Object.fromEntries(
          Object.entries({ ...amounts, currency: estimate.currency }).filter(([, value]) => value !== undefined),
        ) as Record<string, string | number>,
        confidence: estimate.confidence ?? null,
        basis: { evidenceIds: cite(estimate.citationIds), factIds: [], comparableIds: [] },
      });
    });
    const comparables: NonNullable<ResearchResultRecordInput['comparables']> = [];
    for (const [at, comparable] of (record.comparables ?? []).entries()) {
      const price = decimalFrom(comparable.price);
      const shipping = comparable.shipping === undefined ? undefined : decimalFrom(comparable.shipping);
      if (price === null || shipping === null) {
        diagnostics.push(diagnostic('error', 'unrepresentable_amount', ['records', index, 'comparables', at], 'Amount cannot be written as a decimal'));
        continue;
      }
      comparables.push({
        id: comparable.comparableId,
        kind: comparable.evidenceType === 'active_asking' ? 'asking' : comparable.evidenceType === 'completed_sale' ? 'sold' : 'retail',
        market: comparable.channel.slice(0, 120),
        price,
        priceCertainty: 'exact',
        currency: comparable.currency.toUpperCase(),
        shipping:
          shipping === undefined
            ? { status: 'unknown' }
            : /^0(\.0+)?$/.test(shipping)
              ? { status: 'free' }
              : { status: 'charged', amount: shipping },
        sampleSize: comparable.sampleSize ?? 1,
        sampleWindow: comparable.sampleWindow ?? null,
        condition: comparable.condition ?? null,
        observedAt: comparable.observedAt ?? null,
        soldAt: comparable.evidenceType === 'completed_sale' ? (comparable.soldAt ?? null) : null,
        url: comparable.url && /^https?:/i.test(comparable.url) ? comparable.url : null,
        evidenceIds: comparable.citationId ? cite([comparable.citationId]) : [],
        notes: comparable.notes ? comparable.notes : null,
      });
    }
    records.push({
      taskId: task.id,
      subject: task.subject,
      status: record.status === 'valid' ? 'complete' : record.status === 'partial' ? 'partial' : 'failed',
      claims,
      estimates,
      comparables,
      risks: record.risks.map((risk) => ({ description: risk.description, severity: risk.severity, evidenceIds: cite(risk.citationIds) })),
      issues: record.diagnostics.map((item) => ({ code: item.code.slice(0, 100), message: item.message })),
    });
  });

  const candidate: ResearchResultInput = {
    format: RESULT_FORMAT,
    version: SCHEMA_VERSION,
    packet: { id: packet.id, contentHash: packet.contentHash },
    resultId: legacy.resultId,
    completedAt: legacy.completedAt,
    evidence: [...evidence.values()],
    records,
  };
  const upgraded = researchResultSchema.safeParse(candidate);
  if (!upgraded.success) return { ok: false, diagnostics: [...diagnostics, ...schemaDiagnostics(upgraded.error.issues)] };
  if (diagnostics.some((item) => item.severity === 'error')) return { ok: false, diagnostics };
  return { ok: true, value: upgraded.data, diagnostics };
}
