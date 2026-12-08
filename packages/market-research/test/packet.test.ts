import { describe, expect, it } from 'bun:test';

import {
  createResearchBatches,
  createResearchPacket,
  deriveTaskId,
  MarketResearchError,
  packetIdentity,
  parseResearchPacket,
  researchPacketJsonSchema,
  type TaskInput,
} from '../src/index.ts';
import { clockTask, createdAt, lampTask, packet } from './fixtures.ts';

type JsonValue = number | JsonValue[];

function nested(levels: number): JsonValue {
  let value: JsonValue = 1;
  for (let level = 0; level < levels; level += 1) value = [value];
  return value;
}

describe('packet identity', () => {
  it('gives identical content the identical id and hash, whenever it is made', () => {
    const first = packet();
    const again = createResearchPacket({ tasks: [lampTask, clockTask], createdAt: new Date('2027-01-01T00:00:00Z') });
    expect(again.id).toBe(first.id);
    expect(again.contentHash).toBe(first.contentHash);
    expect(again.createdAt).toBe('2027-01-01T00:00:00.000Z');
    expect(first.id).toMatch(/^mrp_[0-9a-f]{32}$/);
    expect(first.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('ignores key order but not task order', () => {
    const reordered: TaskInput = {
      knownFacts: lampTask.knownFacts!,
      questions: lampTask.questions!,
      title: lampTask.title,
      related: lampTask.related!,
      subject: { id: 'item-42', namespace: 'inventory' },
      id: 'task-lamp',
    };
    expect(packet([reordered, clockTask]).contentHash).toBe(packet().contentHash);
    expect(packet([clockTask, lampTask]).id).not.toBe(packet().id);
  });

  it('keeps the id but changes the hash when only facts or wording change', () => {
    const refreshed = packet([{ ...lampTask, knownFacts: [], title: 'Brass desk lamp' }, clockTask]);
    expect(refreshed.id).toBe(packet().id);
    expect(refreshed.contentHash).not.toBe(packet().contentHash);
    const otherSubject = packet([{ ...lampTask, subject: { namespace: 'inventory', id: 'item-43' } }, clockTask]);
    expect(otherSubject.id).not.toBe(packet().id);
  });

  it('derives task ids from the trimmed subject when none is given', () => {
    const { id: _id, ...withoutId } = lampTask;
    const made = packet([withoutId]);
    expect(made.tasks[0]!.id).toBe(deriveTaskId({ namespace: 'inventory', id: 'item-42' }));
    expect(made.tasks[0]!.id).toMatch(/^t_[0-9a-f]{16}$/);
    const padded = packet([{ ...withoutId, subject: { namespace: 'inventory', id: '  item-42 ' } }]);
    expect(padded.tasks[0]!.id).toBe(made.tasks[0]!.id);
    expect(padded.tasks[0]!.subject.id).toBe('item-42');
  });

  it('never shares default arrays or objects between packets', () => {
    const task: TaskInput = { subject: { namespace: 'inventory', id: 'item-1' }, title: 'Lamp' };
    const first = packet([task]);
    first.tasks[0]!.constraints.currencies.push('EUR');
    first.tasks[0]!.requested.pop();
    first.tasks[0]!.knownFacts.push({ key: 'k', value: 1, observedAt: null, source: { label: 'x', url: null } });
    first.metadata.note = 'changed';
    const second = packet([task]);
    expect(second.tasks[0]!.constraints.currencies).toEqual([]);
    expect(second.tasks[0]!.requested).toHaveLength(7);
    expect(second.tasks[0]!.knownFacts).toEqual([]);
    expect(second.metadata).toEqual({});
  });

  it('refuses invalid and conflicting tasks with diagnostics', () => {
    const attempt = (tasks: TaskInput[]) => {
      try {
        createResearchPacket({ tasks, createdAt });
        return null;
      } catch (error) {
        expect(error).toBeInstanceOf(MarketResearchError);
        return error as MarketResearchError;
      }
    };
    expect(attempt([])?.kind).toBe('invalid_input');
    expect(attempt([{ ...lampTask, subject: { namespace: 'Bad Namespace', id: 'x' } }])?.diagnostics[0]?.path).toEqual([
      'tasks',
      0,
      'subject',
      'namespace',
    ]);
    expect(attempt([lampTask, { ...clockTask, id: 'task-lamp' }])?.diagnostics.map((item) => item.code)).toEqual(['duplicate_task_id']);
    expect(attempt([lampTask, { ...clockTask, subject: lampTask.subject }])?.diagnostics.map((item) => item.code)).toEqual([
      'conflicting_reference',
    ]);
    expect(() => createResearchPacket({ tasks: [lampTask], createdAt: '16 Sept 2026' })).toThrow(MarketResearchError);
    expect(attempt([{ ...lampTask, title: 'Lamp \ud800' }])?.diagnostics.map((item) => item.path)).toEqual([['tasks', 0, 'title']]);
    expect(attempt([{ ...lampTask, subject: { namespace: 'inventory', id: '\udc00' } }])?.kind).toBe('invalid_input');
    expect(
      attempt([{ ...lampTask, knownFacts: [{ key: 'k', value: { '\ud800': 1 }, source: { label: 'x' } }] }])?.diagnostics[0]?.path,
    ).toEqual(['tasks', 0, 'knownFacts', 0, 'value']);
    expect(() => createResearchPacket({ tasks: [lampTask], createdAt, metadata: { note: '\ud800' } })).toThrow(MarketResearchError);
    expect(attempt([{ ...lampTask, knownFacts: [{ key: 'k', value: nested(100), source: { label: 'x' } }] }])?.diagnostics[0]?.code).toBe(
      'input_too_deep',
    );
    expect(() => createResearchPacket({ tasks: [lampTask], createdAt: new Date(Number.NaN) })).toThrow(MarketResearchError);
  });
});

describe('batches', () => {
  const many = Array.from({ length: 5 }, (_, index): TaskInput => ({
    subject: { namespace: 'inventory', id: `item-${index}` },
    title: `Item ${index}`,
  }));

  it('splits tasks into packets in order', () => {
    const packets = createResearchBatches(many, { maxTasksPerPacket: 2, createdAt });
    expect(packets.map((item) => item.tasks.length)).toEqual([2, 2, 1]);
    expect(packets.flatMap((item) => item.tasks.map((task) => task.subject.id))).toEqual(many.map((task) => task.subject.id));
    expect(new Set(packets.map((item) => item.id)).size).toBe(3);
  });

  it('refuses a subject repeated across packets and bad sizes', () => {
    expect(() => createResearchBatches([...many, many[0]!], { maxTasksPerPacket: 2, createdAt })).toThrow(MarketResearchError);
    expect(() => createResearchBatches(many, { maxTasksPerPacket: 0, createdAt })).toThrow(MarketResearchError);
    expect(() => createResearchBatches([], { maxTasksPerPacket: 2, createdAt })).toThrow(MarketResearchError);
  });
});

describe('parsing stored packets', () => {
  it('round-trips through JSON text', () => {
    const made = packet();
    const parsed = parseResearchPacket(JSON.stringify(made));
    expect(parsed.ok && parsed.value).toEqual(made);
  });

  it('detects tampering, malformed input, legacy and future versions without throwing', () => {
    const made = packet();
    const tampered = structuredClone(made);
    tampered.tasks[0]!.title = 'Changed';
    const codes = (input: unknown) => parseResearchPacket(input).diagnostics.map((item) => item.code);
    expect(codes(tampered)).toEqual(['packet_hash_mismatch']);
    const renamed = structuredClone(made);
    renamed.tasks[0]!.id = 'task-renamed';
    expect(codes(renamed)).toEqual(['packet_id_mismatch', 'packet_hash_mismatch']);
    expect(codes('{nope')).toEqual(['invalid_json']);
    expect(codes(null)).toEqual(['invalid_field']);
    expect(codes([])).toEqual(['invalid_field']);
    expect(codes({ packetVersion: '1.0' })).toEqual(['legacy_format']);
    expect(codes({ ...made, version: '3.0' })).toEqual(['version_mismatch']);
    expect(codes({ ...made, extra: true })).toEqual(['unrecognized_field']);
    expect(codes('x'.repeat(20))).toEqual(['invalid_json']);
    expect(parseResearchPacket(JSON.stringify(made), { maxInputLength: 10 }).diagnostics[0]?.code).toBe('input_too_large');
    expect(codes({ ...made, title: '\ud800' })).toEqual(['invalid_field']);
    expect(codes(JSON.stringify({ ...made, title: 'x' }).replace('"title":"x"', '"title":"\\ud800"'))).toEqual(['invalid_field']);
  });

  it('refuses deeply nested input, as text or as a value, without overflowing the stack', () => {
    const made = packet();
    const text = JSON.stringify(made).replace('"Own catalog"', '"Own catalog","x":1');
    expect(parseResearchPacket(text).ok).toBe(false);
    const deepText = JSON.stringify(made).replace('"42.00"', JSON.stringify(nested(20_000)));
    expect(parseResearchPacket(deepText).diagnostics.map((item) => item.code)).toEqual(['input_too_deep']);
    expect(parseResearchPacket(JSON.parse(deepText)).diagnostics.map((item) => item.code)).toEqual(['input_too_deep']);
    const shallow = JSON.stringify(made).replace('"42.00"', JSON.stringify(nested(40)));
    expect(parseResearchPacket(shallow).ok).toBe(false); // hash no longer matches, but it was read
    expect(parseResearchPacket(shallow).diagnostics.map((item) => item.code)).toEqual(['packet_hash_mismatch']);
    const cyclic: Record<string, unknown> = { ...made };
    cyclic.self = cyclic;
    expect(parseResearchPacket(cyclic).diagnostics.map((item) => item.code)).toEqual(['input_too_deep']);
  });

  it('recomputes identity from content', () => {
    const made = packet();
    expect(packetIdentity(made)).toEqual({ id: made.id, contentHash: made.contentHash });
  });

  it('publishes a JSON Schema for packets', () => {
    const schema = researchPacketJsonSchema();
    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
    expect((schema.required as string[]).toSorted()).toEqual(['contentHash', 'createdAt', 'format', 'id', 'tasks', 'version']);
  });
});
