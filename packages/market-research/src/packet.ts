import { isWellFormed, sha256Hex } from './canonical.ts';
import { diagnostic, MarketResearchError, schemaDiagnostics, type Diagnostic } from './errors.ts';
import { DEFAULT_MAX_INPUT_LENGTH, isRecord, MAX_INPUT_DEPTH, readJsonInput, valueDepth } from './json-input.ts';
import {
  PACKET_FORMAT,
  refKey,
  researchPacketSchema,
  SCHEMA_VERSION,
  type PacketReference,
  type ResearchPacket,
  type ResearchTask,
  type ResearchTaskInput,
} from './schemas.ts';

/** A task as callers write it. Without an `id`, one is derived from the subject (`t_` + 16 hex digits). */
export type TaskInput = Omit<ResearchTaskInput, 'id'> & { id?: string };

export interface PacketInput {
  tasks: readonly TaskInput[];
  /** When the packet was made, from the caller's clock. Recorded, never hashed. */
  createdAt: string | Date;
  title?: string | null;
  /** General instructions for the researcher. Part of the content hash. */
  instructions?: string | null;
  /** Caller bookkeeping, such as a legacy id. Part of the content hash, not the identity. */
  metadata?: Record<string, string>;
}

type PacketBody = Omit<ResearchPacket, 'id' | 'contentHash' | 'createdAt'>;

/**
 * What the packet asks about: every task's id, subject, related references and
 * requested sections. Wording, questions, constraints, known facts, instructions
 * and metadata are content, not identity.
 */
function identityOf(body: PacketBody): unknown {
  return {
    format: body.format,
    major: body.version.split('.')[0],
    tasks: body.tasks.map((task) => ({
      id: task.id,
      subject: task.subject,
      related: task.related,
      requested: task.requested,
    })),
  };
}

function contentOf(body: PacketBody): unknown {
  return body;
}

/** Recomputes a packet's `id` and `contentHash` from its content. */
export function packetIdentity(packet: ResearchPacket): PacketReference {
  const { id: _id, contentHash: _contentHash, createdAt: _createdAt, ...rest } = packet;
  return {
    id: `mrp_${sha256Hex(identityOf(rest)).slice(0, 32)}`,
    contentHash: `sha256:${sha256Hex(contentOf(rest))}`,
  };
}

/** Derives a task id from its subject, so the same subject always gets the same id. */
export function deriveTaskId(subject: { namespace: string; id: string }): string {
  return `t_${sha256Hex({ namespace: subject.namespace.trim(), id: subject.id.trim() }).slice(0, 16)}`;
}

function taskConflicts(tasks: readonly ResearchTask[], prefix: (string | number)[]): Diagnostic[] {
  const found: Diagnostic[] = [];
  const ids = new Map<string, number>();
  const subjects = new Map<string, number>();
  tasks.forEach((task, index) => {
    const path = [...prefix, index];
    if (ids.has(task.id)) {
      found.push(diagnostic('error', 'duplicate_task_id', [...path, 'id'], `Task id repeats task ${ids.get(task.id)}`));
    } else ids.set(task.id, index);
    const subject = refKey(task.subject);
    if (subjects.has(subject)) {
      found.push(
        diagnostic('error', 'conflicting_reference', [...path, 'subject'], `Subject is already researched by task ${subjects.get(subject)}`),
      );
    } else subjects.set(subject, index);
  });
  return found;
}

function createdAtString(value: string | Date): string {
  if (typeof value === 'string') return value;
  if (Number.isNaN(value.getTime())) throw new MarketResearchError('invalid_input', 'createdAt is an invalid Date');
  return value.toISOString();
}

/**
 * Builds a packet. The id and content hash are computed, so identical content
 * yields the identical packet apart from `createdAt`. Throws
 * `MarketResearchError` (`invalid_input`, with diagnostics) for invalid input.
 */
export function createResearchPacket(input: PacketInput): ResearchPacket {
  if (valueDepth([input.tasks, input.metadata], MAX_INPUT_DEPTH) > MAX_INPUT_DEPTH) {
    throw new MarketResearchError('invalid_input', 'The packet input is nested too deeply', [
      diagnostic('error', 'input_too_deep', ['tasks'], `Input is nested more than ${MAX_INPUT_DEPTH} levels deep`),
    ]);
  }
  const candidate = {
    format: PACKET_FORMAT,
    version: SCHEMA_VERSION,
    id: 'mrp_00000000000000000000000000000000',
    contentHash: `sha256:${'0'.repeat(64)}`,
    createdAt: createdAtString(input.createdAt),
    title: input.title ?? null,
    instructions: input.instructions ?? null,
    metadata: input.metadata ?? {},
    tasks: input.tasks.map((task) => {
      const subject = isRecord(task.subject) ? task.subject : null;
      const id =
        task.id ??
        (subject &&
        typeof subject.namespace === 'string' &&
        typeof subject.id === 'string' &&
        isWellFormed(subject.namespace) &&
        isWellFormed(subject.id)
          ? deriveTaskId(task.subject)
          : '');
      return { ...task, id };
    }),
  };
  const parsed = researchPacketSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new MarketResearchError('invalid_input', 'The packet input is invalid', schemaDiagnostics(parsed.error.issues));
  }
  const conflicts = taskConflicts(parsed.data.tasks, ['tasks']);
  if (conflicts.length > 0) throw new MarketResearchError('invalid_input', 'The packet has conflicting tasks', conflicts);
  return { ...parsed.data, ...packetIdentity(parsed.data) };
}

export interface BatchOptions extends Omit<PacketInput, 'tasks'> {
  /** Tasks per packet, 1 to 1000. */
  maxTasksPerPacket: number;
}

/**
 * Splits tasks into packets of at most `maxTasksPerPacket`, in order. Every
 * task must be valid and no subject may repeat across the whole batch.
 */
export function createResearchBatches(tasks: readonly TaskInput[], options: BatchOptions): ResearchPacket[] {
  const size = options.maxTasksPerPacket;
  if (!Number.isInteger(size) || size < 1 || size > 1000) {
    throw new MarketResearchError('invalid_input', 'maxTasksPerPacket must be a whole number from 1 to 1000');
  }
  if (tasks.length === 0) throw new MarketResearchError('invalid_input', 'At least one task is required');
  const { maxTasksPerPacket: _size, ...shared } = options;
  const packets: ResearchPacket[] = [];
  for (let start = 0; start < tasks.length; start += size) {
    packets.push(createResearchPacket({ ...shared, tasks: tasks.slice(start, start + size) }));
  }
  const all = packets.flatMap((packet) => packet.tasks);
  const conflicts = taskConflicts(all, ['tasks']);
  if (conflicts.length > 0) throw new MarketResearchError('invalid_input', 'The batch has conflicting tasks', conflicts);
  return packets;
}

export type ParseOutcome<T> = { ok: true; value: T; diagnostics: Diagnostic[] } | { ok: false; diagnostics: Diagnostic[] };

export interface ParseOptions {
  /** Longest JSON text accepted. Default 10,000,000 characters. */
  maxInputLength?: number;
}

/**
 * Validates a stored or received packet (JSON text or a parsed value): its
 * shape, unique tasks, and that its id and content hash match its content.
 * Never throws.
 */
export function parseResearchPacket(input: unknown, options: ParseOptions = {}): ParseOutcome<ResearchPacket> {
  const read = readJsonInput(input, options.maxInputLength ?? DEFAULT_MAX_INPUT_LENGTH);
  if (!read.ok) return { ok: false, diagnostics: [read.diagnostic] };
  const value = read.value;
  if (isRecord(value) && 'packetVersion' in value) {
    return {
      ok: false,
      diagnostics: [diagnostic('error', 'legacy_format', [], 'This is a version 1 packet; convert it with upgradeLegacyPacket')],
    };
  }
  if (isRecord(value) && typeof value.version === 'string' && value.version !== SCHEMA_VERSION && value.format === PACKET_FORMAT) {
    return { ok: false, diagnostics: [diagnostic('error', 'version_mismatch', ['version'], `Expected version ${SCHEMA_VERSION}`)] };
  }
  const parsed = researchPacketSchema.safeParse(value);
  if (!parsed.success) return { ok: false, diagnostics: schemaDiagnostics(parsed.error.issues) };
  const diagnostics = taskConflicts(parsed.data.tasks, ['tasks']);
  const expected = packetIdentity(parsed.data);
  if (expected.id !== parsed.data.id) {
    diagnostics.push(diagnostic('error', 'packet_id_mismatch', ['id'], 'The id does not match the packet content'));
  }
  if (expected.contentHash !== parsed.data.contentHash) {
    diagnostics.push(diagnostic('error', 'packet_hash_mismatch', ['contentHash'], 'The content hash does not match the packet content'));
  }
  return diagnostics.length > 0 ? { ok: false, diagnostics } : { ok: true, value: parsed.data, diagnostics };
}

/** Throws unless `packet` is intact. Used before previewing results against it. */
export function assertPacket(packet: ResearchPacket): ResearchPacket {
  const parsed = parseResearchPacket(packet);
  if (!parsed.ok) throw new MarketResearchError('invalid_packet', 'The packet is invalid or was changed after it was made', parsed.diagnostics);
  return parsed.value;
}

/** The reference a result must carry to answer this packet. */
export function packetReference(packet: ResearchPacket): PacketReference {
  return { id: packet.id, contentHash: packet.contentHash };
}
