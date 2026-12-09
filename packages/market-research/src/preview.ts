import { canonicalJson, sha256Hex } from './canonical.ts';
import { comparableDate, comparableFingerprint, instant } from './comparables.ts';
import { diagnostic, schemaDiagnostics, type Diagnostic, type DiagnosticPath } from './errors.ts';
import { DEFAULT_MAX_INPUT_LENGTH, isRecord, MAX_INPUT_DEPTH, readJsonInput, valueDepth } from './json-input.ts';
import { assertPacket, type ParseOptions } from './packet.ts';
import {
  evidenceSchema,
  RESULT_FORMAT,
  researchResultRecordSchema,
  researchResultSchema,
  SCHEMA_VERSION,
  sameRef,
  timestampSchema,
  type Evidence,
  type PacketReference,
  type ResearchPacket,
  type ResearchResult,
  type ResearchResultRecord,
  type ResearchTask,
} from './schemas.ts';
import { z } from 'zod';

export type PreviewStatus = 'accepted' | 'partial' | 'rejected';

export interface PreviewRecord {
  /** Position in the submitted `records` array. */
  index: number;
  /** The task it claims to answer, when it says. */
  taskId: string | null;
  status: 'accepted' | 'rejected';
  /** The normalized record, when it passed validation (also for some rejected records). */
  record: ResearchResultRecord | null;
  diagnostics: Diagnostic[];
}

export interface ResultPreview {
  /**
   * `accepted`: every task answered completely and every record valid.
   * `partial`: some records are usable. `rejected`: nothing is usable.
   */
  status: PreviewStatus;
  /** The packet previewed against. */
  packet: PacketReference;
  resultId: string | null;
  completedAt: string | null;
  /** Identity of the submitted content; see `compareSubmissions`. `null` when the input is not a JSON object. */
  resultHash: string | null;
  /** Every diagnostic, document-level and per record, with full paths. */
  diagnostics: Diagnostic[];
  records: PreviewRecord[];
  /** The accepted records, in submitted order. */
  accepted: ResearchResultRecord[];
  /** Valid, unique evidence entries. Accepted records cite only these. */
  evidence: Evidence[];
  /** Tasks in the packet that no accepted record answers. */
  missingTaskIds: string[];
  /**
   * The accepted part as a complete, valid result document, or `null` when
   * nothing was accepted. Rejected records and unused evidence are left out.
   */
  result: ResearchResult | null;
}

const envelopeSchema = z.strictObject({
  format: z.literal(RESULT_FORMAT),
  version: z.literal(SCHEMA_VERSION),
  packet: z.strictObject({ id: z.string(), contentHash: z.string() }),
  resultId: researchResultRecordSchema.shape.taskId,
  completedAt: timestampSchema,
  producedBy: z.unknown().optional(),
  evidence: z.array(z.unknown()).optional(),
  records: z.array(z.unknown()),
});

const producedBySchema = researchResultSchema.shape.producedBy;

/** The submission as the schemas normalize it, as far as it is valid, without `completedAt`. */
function hashable(value: Record<string, unknown>): Record<string, unknown> {
  const { completedAt: _completedAt, ...rest } = value;
  const normalized = (schema: { safeParse(input: unknown): { success: boolean; data?: unknown } }, input: unknown) => {
    const parsed = schema.safeParse(input);
    return parsed.success ? parsed.data : input;
  };
  const out: Record<string, unknown> = { ...rest };
  if (typeof rest.resultId === 'string') out.resultId = rest.resultId.trim();
  out.producedBy = normalized(producedBySchema, rest.producedBy);
  out.evidence = Array.isArray(rest.evidence)
    ? rest.evidence.map((entry) => normalized(evidenceSchema, entry))
    : rest.evidence === undefined
      ? []
      : rest.evidence;
  if (Array.isArray(rest.records)) out.records = rest.records.map((record) => normalized(researchResultRecordSchema, record));
  return out;
}

/**
 * A content hash of a submission: SHA-256 of its canonical JSON after schema
 * normalization (trimmed text, defaults filled in), without `completedAt`. Key
 * order, whitespace and omitted defaults do not change it, and re-previewing a
 * preview's `result` gives the same hash when every record and evidence entry
 * was used. `null` for anything that is not a JSON object of bounded depth.
 */
export function resultContentHash(value: unknown): string | null {
  if (!isRecord(value) || valueDepth(value, MAX_INPUT_DEPTH) > MAX_INPUT_DEPTH) return null;
  try {
    return `sha256:${sha256Hex(hashable(value))}`;
  } catch {
    return null;
  }
}

export type SubmissionComparison = 'identical' | 'conflict' | 'distinct';

/**
 * How a new submission relates to a stored one for the same packet.
 * `identical`: a retry of the same submission (store once). `conflict`: the same
 * `resultId` with different content (refuse; results are immutable).
 * `distinct`: a different submission.
 */
export function compareSubmissions(
  stored: { resultId: string; resultHash: string },
  incoming: { resultId: string; resultHash: string },
): SubmissionComparison {
  if (stored.resultId !== incoming.resultId) return 'distinct';
  return stored.resultHash === incoming.resultHash ? 'identical' : 'conflict';
}

function rejectAll(packet: ResearchPacket, value: unknown, diagnostics: Diagnostic[]): ResultPreview {
  const record = isRecord(value) ? value : {};
  return {
    status: 'rejected',
    packet: { id: packet.id, contentHash: packet.contentHash },
    resultId: typeof record.resultId === 'string' ? record.resultId : null,
    completedAt: typeof record.completedAt === 'string' ? record.completedAt : null,
    resultHash: resultContentHash(value),
    diagnostics,
    records: [],
    accepted: [],
    evidence: [],
    missingTaskIds: packet.tasks.map((task) => task.id),
    result: null,
  };
}

function envelopeDiagnostics(packet: ResearchPacket, value: unknown): Diagnostic[] {
  if (!isRecord(value)) return [diagnostic('error', 'invalid_result', [], 'A research result must be a JSON object')];
  if ('resultVersion' in value || 'packetVersion' in value) {
    return [diagnostic('error', 'legacy_format', [], 'This is a version 1 result; convert it with upgradeLegacyResult')];
  }
  if (value.format !== RESULT_FORMAT) {
    return [diagnostic('error', 'unsupported_format', ['format'], `Expected format "${RESULT_FORMAT}"`)];
  }
  if (value.version !== SCHEMA_VERSION) {
    return [diagnostic('error', 'version_mismatch', ['version'], `Expected version ${SCHEMA_VERSION}`)];
  }
  const found: Diagnostic[] = [];
  const reference = isRecord(value.packet) ? value.packet : {};
  if (reference.id !== packet.id) {
    found.push(diagnostic('error', 'packet_mismatch', ['packet', 'id'], 'The result answers a different packet'));
  } else if (reference.contentHash !== packet.contentHash) {
    found.push(
      diagnostic('error', 'stale_packet', ['packet', 'contentHash'], 'The result answers another revision of this packet'),
    );
  }
  return found;
}

/**
 * Validates a submitted result (JSON text or a parsed value) against the packet
 * it answers, without changing either. Untrusted input never throws; an
 * invalid or altered `packet` throws `MarketResearchError` (`invalid_packet`).
 *
 * Document-level problems (not an object, wrong format or version, another
 * packet, a stale revision) reject everything. Otherwise each record is
 * accepted or rejected on its own: a record with any `error` diagnostic is
 * rejected; warnings and notes do not reject.
 */
export function previewResult(packet: ResearchPacket, input: unknown, options: ParseOptions = {}): ResultPreview {
  const verified = assertPacket(packet);
  const read = readJsonInput(input, options.maxInputLength ?? DEFAULT_MAX_INPUT_LENGTH);
  if (!read.ok) return rejectAll(verified, undefined, [read.diagnostic]);
  const value = read.value;

  const fatal = envelopeDiagnostics(verified, value);
  if (fatal.length > 0) return rejectAll(verified, value, fatal);
  const envelope = envelopeSchema.safeParse(value);
  if (!envelope.success) return rejectAll(verified, value, schemaDiagnostics(envelope.error.issues));
  const producedBy = producedBySchema.safeParse(envelope.data.producedBy ?? null);
  const diagnostics: Diagnostic[] = producedBy.success ? [] : schemaDiagnostics(producedBy.error.issues, ['producedBy']);

  // Evidence: valid entries by id; a repeated id with other content poisons that id.
  const evidence = new Map<string, Evidence>();
  const poisoned = new Set<string>();
  const evidenceByLocation = new Map<string, string>();
  (envelope.data.evidence ?? []).forEach((raw, index) => {
    const path: DiagnosticPath = ['evidence', index];
    const parsed = evidenceSchema.safeParse(raw);
    if (!parsed.success) {
      diagnostics.push(...schemaDiagnostics(parsed.error.issues, path));
      if (isRecord(raw) && typeof raw.id === 'string') poisoned.add(raw.id.trim());
      return;
    }
    const entry = parsed.data;
    const existing = evidence.get(entry.id);
    if (existing) {
      if (canonicalJson(existing) === canonicalJson(entry)) {
        diagnostics.push(diagnostic('warning', 'duplicate_evidence', [...path, 'id'], 'The same evidence entry appears twice'));
      } else {
        diagnostics.push(
          diagnostic('error', 'conflicting_evidence', [...path, 'id'], 'Two different evidence entries share this id'),
        );
        poisoned.add(entry.id);
      }
      return;
    }
    if (entry.url !== null) {
      const location = JSON.stringify([entry.url, entry.locator, entry.retrievedAt]);
      const other = evidenceByLocation.get(location);
      if (other !== undefined) {
        diagnostics.push(
          diagnostic('warning', 'duplicate_evidence', [...path, 'url'], 'Another evidence entry has the same source and retrieval date'),
        );
      } else evidenceByLocation.set(location, entry.id);
    }
    if (entry.retrievedAt === null) {
      diagnostics.push(diagnostic('warning', 'retrieval_date_missing', [...path, 'retrievedAt'], 'Retrieval date not recorded'));
    }
    if (entry.kind !== 'researcher_note' && entry.url === null && entry.locator === null) {
      diagnostics.push(diagnostic('warning', 'evidence_unlocatable', [...path], 'Neither a URL nor a locator says where to find this source'));
    }
    evidence.set(entry.id, entry);
  });
  for (const id of poisoned) evidence.delete(id);

  const tasksById = new Map(verified.tasks.map((task) => [task.id, task]));
  const answered = new Map<string, number>();
  const comparableIds = new Map<string, number>();
  const fingerprints = new Map<string, string>();
  const records: PreviewRecord[] = [];
  const recordDiagnostics: Diagnostic[] = [];

  if (envelope.data.records.length === 0) {
    return rejectAll(verified, value, [...diagnostics, diagnostic('error', 'no_records', ['records'], 'The result has no records')]);
  }

  envelope.data.records.forEach((raw, index) => {
    const path: DiagnosticPath = ['records', index];
    const taskId = isRecord(raw) && typeof raw.taskId === 'string' ? raw.taskId.trim() : null;
    const parsed = researchResultRecordSchema.safeParse(raw);
    if (!parsed.success) {
      const found = schemaDiagnostics(parsed.error.issues, path);
      records.push({ index, taskId, status: 'rejected', record: null, diagnostics: found });
      recordDiagnostics.push(...found);
      return;
    }
    const record = parsed.data;
    const found = checkRecord(record, path, {
      task: tasksById.get(record.taskId) ?? null,
      tasks: verified.tasks,
      evidence,
      poisoned,
      answered,
      index,
      comparableIds,
      fingerprints,
    });
    const rejected = found.some((item) => item.severity === 'error');
    if (!rejected) answered.set(record.taskId, index);
    records.push({ index, taskId: record.taskId, status: rejected ? 'rejected' : 'accepted', record, diagnostics: found });
    recordDiagnostics.push(...found);
  });

  const accepted = records.flatMap((item) => (item.status === 'accepted' && item.record ? [item.record] : []));
  const missingTaskIds = verified.tasks.filter((task) => !answered.has(task.id)).map((task) => task.id);
  for (const id of missingTaskIds) {
    diagnostics.push(diagnostic('info', 'missing_task', ['records'], `No accepted record answers task ${JSON.stringify(id)}`));
  }
  const allDiagnostics = [...diagnostics, ...recordDiagnostics];
  const cited = new Set(accepted.flatMap(citedEvidence));
  const usedEvidence = [...evidence.values()].filter((entry) => cited.has(entry.id));
  const complete = accepted.every((record) => record.status === 'complete');
  const status: PreviewStatus =
    accepted.length === 0
      ? 'rejected'
      : records.every((item) => item.status === 'accepted') && missingTaskIds.length === 0 && complete
        ? 'accepted'
        : 'partial';

  return {
    status,
    packet: { id: verified.id, contentHash: verified.contentHash },
    resultId: envelope.data.resultId,
    completedAt: envelope.data.completedAt,
    resultHash: resultContentHash(value),
    diagnostics: allDiagnostics,
    records,
    accepted,
    evidence: [...evidence.values()],
    missingTaskIds,
    result:
      accepted.length === 0
        ? null
        : {
            format: RESULT_FORMAT,
            version: SCHEMA_VERSION,
            packet: { id: verified.id, contentHash: verified.contentHash },
            resultId: envelope.data.resultId,
            completedAt: envelope.data.completedAt,
            producedBy: producedBy.success ? producedBy.data : null,
            evidence: usedEvidence,
            records: accepted,
          },
  };
}

function citedEvidence(record: ResearchResultRecord): string[] {
  return [
    ...record.facts.flatMap((fact) => fact.evidenceIds),
    ...record.claims.flatMap((claim) => claim.basis.evidenceIds),
    ...record.comparables.flatMap((comparable) => comparable.evidenceIds),
    ...record.estimates.flatMap((estimate) => estimate.evidenceIds),
    ...(record.demand?.evidenceIds ?? []),
    ...(record.liquidity?.evidenceIds ?? []),
    ...record.risks.flatMap((risk) => risk.evidenceIds),
  ];
}

interface RecordContext {
  task: ResearchTask | null;
  tasks: readonly ResearchTask[];
  evidence: Map<string, Evidence>;
  poisoned: Set<string>;
  answered: Map<string, number>;
  index: number;
  comparableIds: Map<string, number>;
  fingerprints: Map<string, string>;
}

function checkRecord(record: ResearchResultRecord, path: DiagnosticPath, context: RecordContext): Diagnostic[] {
  const found: Diagnostic[] = [];
  const add = (severity: Diagnostic['severity'], code: string, where: DiagnosticPath, message: string) =>
    found.push(diagnostic(severity, code, [...path, ...where], message));

  // References.
  const task = context.task;
  if (!task) {
    const bySubject = context.tasks.find((candidate) => sameRef(candidate.subject, record.subject));
    if (bySubject) add('error', 'conflicting_reference', ['taskId'], 'The subject belongs to a different task id');
    else add('error', 'unknown_task', ['taskId'], 'The packet has no task with this id');
  } else {
    if (!sameRef(task.subject, record.subject)) {
      add('error', 'conflicting_reference', ['subject'], 'The subject does not match the task');
    }
    const earlier = context.answered.get(record.taskId);
    if (earlier !== undefined) {
      add('error', 'duplicate_record', ['taskId'], `Task already answered by record ${earlier}`);
    }
  }

  // Local ids.
  const factIds = new Set<string>();
  record.facts.forEach((fact, index) => {
    if (factIds.has(fact.id)) add('error', 'duplicate_id', ['facts', index, 'id'], 'Fact id repeats');
    factIds.add(fact.id);
  });
  const claimIds = new Set<string>();
  record.claims.forEach((claim, index) => {
    if (claimIds.has(claim.id)) add('error', 'duplicate_id', ['claims', index, 'id'], 'Claim id repeats');
    claimIds.add(claim.id);
  });
  const localComparables = new Set<string>();
  record.comparables.forEach((comparable, index) => {
    const where = ['comparables', index];
    const earlier = context.comparableIds.get(comparable.id);
    if (earlier !== undefined || localComparables.has(comparable.id)) {
      add('error', 'duplicate_comparable_id', [...where, 'id'], 'Comparable ids must be unique across the whole result');
    }
    localComparables.add(comparable.id);
  });

  const checkEvidence = (ids: readonly string[], where: DiagnosticPath) => {
    ids.forEach((id, index) => {
      if (context.poisoned.has(id)) add('error', 'invalid_evidence_reference', [...where, index], 'Cites an invalid or conflicting evidence entry');
      else if (!context.evidence.has(id)) add('error', 'unknown_evidence', [...where, index], 'Cites evidence the result does not include');
    });
  };

  // Facts versus claims.
  record.facts.forEach((fact, index) => {
    checkEvidence(fact.evidenceIds, ['facts', index, 'evidenceIds']);
    const sources = fact.evidenceIds.map((id) => context.evidence.get(id)).filter((entry) => entry !== undefined);
    if (sources.length > 0 && sources.every((entry) => entry.kind === 'researcher_note')) {
      add('error', 'fact_without_source', ['facts', index, 'evidenceIds'], 'A fact must cite a source, not only researcher notes; make it a claim');
    }
  });
  record.claims.forEach((claim, index) => {
    const where = ['claims', index, 'basis'];
    checkEvidence(claim.basis.evidenceIds, [...where, 'evidenceIds']);
    claim.basis.factIds.forEach((id, at) => {
      if (!factIds.has(id)) add('error', 'unknown_fact', [...where, 'factIds', at], 'Cites a fact this record does not have');
    });
    claim.basis.comparableIds.forEach((id, at) => {
      if (!localComparables.has(id)) add('error', 'unknown_comparable', [...where, 'comparableIds', at], 'Cites a comparable this record does not have');
    });
    const { evidenceIds, factIds: facts, comparableIds } = claim.basis;
    if (evidenceIds.length + facts.length + comparableIds.length === 0) {
      add('warning', 'unsupported_claim', where, 'The claim rests on no cited evidence, fact or comparable');
    }
  });

  // Comparables.
  const constraints = task?.constraints;
  const localFingerprints = new Map<string, string>();
  record.comparables.forEach((comparable, index) => {
    const where = ['comparables', index];
    checkEvidence(comparable.evidenceIds, [...where, 'evidenceIds']);
    if (comparable.evidenceIds.length === 0 && comparable.url === null) {
      add('warning', 'uncited_comparable', where, 'Neither evidence nor a URL supports this comparable');
    }
    if (comparable.kind === 'sold' && comparable.price === null) {
      add('info', 'unknown_sale_price', [...where, 'price'], 'Sale price not disclosed; counted but not priced');
    }
    if (comparable.match === null) add('info', 'match_unrated', [...where, 'match'], 'Match quality not stated');
    const fingerprint = comparableFingerprint(comparable);
    if (context.fingerprints.has(fingerprint) || localFingerprints.has(fingerprint)) {
      add('warning', 'duplicate_comparable', where, 'Looks like the same observation as an earlier comparable');
    } else localFingerprints.set(fingerprint, comparable.id);
    if (constraints) {
      if (constraints.currencies.length > 0 && !constraints.currencies.includes(comparable.currency)) {
        add('warning', 'outside_constraints', [...where, 'currency'], 'Currency is not one the task asked for');
      }
      if (constraints.comparableKinds.length > 0 && !constraints.comparableKinds.includes(comparable.kind)) {
        add('warning', 'outside_constraints', [...where, 'kind'], 'Kind is not one the task asked for');
      }
      const date = comparableDate(comparable);
      if (constraints.since !== null && date !== null && instant(date) < instant(constraints.since)) {
        add('warning', 'outside_constraints', [...where], 'Older than the task allows');
      }
    }
  });
  record.estimates.forEach((estimate, index) => {
    checkEvidence(estimate.evidenceIds, ['estimates', index, 'evidenceIds']);
    estimate.comparableIds.forEach((id, at) => {
      if (!localComparables.has(id)) add('error', 'unknown_comparable', ['estimates', index, 'comparableIds', at], 'Cites a comparable this record does not have');
    });
  });
  for (const section of ['demand', 'liquidity'] as const) {
    const assessment = record[section];
    if (!assessment) continue;
    checkEvidence(assessment.evidenceIds, [section, 'evidenceIds']);
    assessment.comparableIds.forEach((id, at) => {
      if (!localComparables.has(id)) add('error', 'unknown_comparable', [section, 'comparableIds', at], 'Cites a comparable this record does not have');
    });
  }
  record.risks.forEach((risk, index) => checkEvidence(risk.evidenceIds, ['risks', index, 'evidenceIds']));

  if (task && record.status === 'complete') {
    const present = {
      facts: record.facts.length > 0,
      claims: record.claims.length > 0,
      comparables: record.comparables.length > 0,
      estimates: record.estimates.length > 0,
      demand: record.demand !== null,
      liquidity: record.liquidity !== null,
      risks: record.risks.length > 0,
    };
    const missing = task.requested.filter((section) => !present[section]);
    if (missing.length > 0) add('info', 'requested_sections_missing', [], `Requested but not provided: ${missing.join(', ')}`);
  }

  if (!found.some((item) => item.severity === 'error')) {
    for (const comparable of record.comparables) context.comparableIds.set(comparable.id, context.index);
    for (const [fingerprint, id] of localFingerprints) context.fingerprints.set(fingerprint, id);
  }
  return found;
}

/** One plain sentence describing a preview, for a status line or log. */
export function describePreview(preview: ResultPreview): string {
  const accepted = preview.records.filter((item) => item.status === 'accepted').length;
  const rejected = preview.records.length - accepted;
  const errors = preview.diagnostics.filter((item) => item.severity === 'error').length;
  const warnings = preview.diagnostics.filter((item) => item.severity === 'warning').length;
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
  const next =
    preview.status === 'rejected'
      ? 'Nothing can be imported; fix the errors and validate again.'
      : preview.status === 'partial'
        ? 'Review the diagnostics before importing the accepted records.'
        : 'Ready to import.';
  return `Result ${preview.status}: ${plural(preview.records.length, 'record')}, ${accepted} accepted, ${rejected} rejected, ${plural(preview.missingTaskIds.length, 'task')} unanswered; ${plural(errors, 'error')}, ${plural(warnings, 'warning')}. ${next}`;
}
