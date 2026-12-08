import { describe, expect, it } from 'bun:test';

import {
  compareSubmissions,
  describePreview,
  MarketResearchError,
  previewResult,
  researchResultSchema,
  resultContentHash,
} from '../src/index.ts';
import { clockRecord, clockTask, deepFreeze, evidence, lampRecord, lampTask, packet, result, soldComparable } from './fixtures.ts';

const codes = (items: { code: string; severity?: string }[]) =>
  items.filter((item) => item.severity !== 'info').map((item) => item.code);

describe('previewing a result', () => {
  it('accepts a complete result, keeps the input intact and returns a valid document', () => {
    const p = packet();
    const input = deepFreeze(result(p, [lampRecord(p), clockRecord(p)]));
    const before = JSON.stringify(input);
    const preview = previewResult(p, input);
    expect(preview.status).toBe('partial'); // the clock was not found
    expect(preview.records.map((item) => item.status)).toEqual(['accepted', 'accepted']);
    expect(preview.missingTaskIds).toEqual([]);
    expect(JSON.stringify(input)).toBe(before);
    expect(researchResultSchema.parse(preview.result)).toEqual(preview.result!);

    const done = previewResult(p, result(p, [lampRecord(p), clockRecord(p, { status: 'complete' })]));
    expect(done.status).toBe('accepted');
    expect(describePreview(done)).toBe(
      'Result accepted: 2 records, 2 accepted, 0 rejected, 0 tasks unanswered; 0 errors, 0 warnings. Ready to import.',
    );
  });

  it('parses JSON text and never throws on bad input', () => {
    const p = packet();
    expect(codes(previewResult(p, '{nope').diagnostics)).toEqual(['invalid_json']);
    for (const bad of [null, 42, 'null', [], '[]', { records: 'x' }]) {
      const preview = previewResult(p, bad);
      expect(preview.status).toBe('rejected');
      expect(preview.diagnostics.length).toBeGreaterThan(0);
    }
    const raw = JSON.stringify(result(p, [lampRecord(p)]), null, 2);
    expect(previewResult(p, raw).records[0]?.status).toBe('accepted');
  });

  it('rejects another packet, a stale revision, legacy and unknown versions as a whole', () => {
    const p = packet();
    const refreshed = packet([{ ...lampTask, knownFacts: [] }, clockTask]);
    expect(refreshed.id).toBe(p.id);
    const stale = previewResult(refreshed, result(p, [lampRecord(p)]));
    expect(stale.status).toBe('rejected');
    expect(codes(stale.diagnostics)).toEqual(['stale_packet']);
    const other = packet([clockTask]);
    expect(codes(previewResult(other, result(p, [clockRecord(p)])).diagnostics)).toEqual(['packet_mismatch']);
    expect(codes(previewResult(p, { ...result(p, []), version: '9.0' }).diagnostics)).toEqual(['version_mismatch']);
    expect(codes(previewResult(p, { resultVersion: '1.0', packetId: 'x' }).diagnostics)).toEqual(['legacy_format']);
    expect(codes(previewResult(p, result(p, [])).diagnostics)).toEqual(['no_records']);
  });

  it('throws its own error for a packet that was altered after it was made', () => {
    const p = structuredClone(packet());
    p.tasks[0]!.title = 'Edited by hand';
    expect(() => previewResult(p, {})).toThrow(MarketResearchError);
  });

  it('accepts the good records of a partial submission and keeps the bad ones with diagnostics', () => {
    const p = packet();
    const broken = { ...lampRecord(p), status: 'valid' };
    const preview = previewResult(p, result(p, [broken, clockRecord(p)]));
    expect(preview.status).toBe('partial');
    expect(preview.records[0]).toMatchObject({ status: 'rejected', record: null, taskId: 'task-lamp' });
    expect(preview.records[0]!.diagnostics[0]!.path).toEqual(['records', 0, 'status']);
    expect(preview.missingTaskIds).toEqual(['task-lamp']);
    expect(preview.accepted.map((record) => record.taskId)).toEqual(['task-clock']);
    expect(preview.result!.records).toHaveLength(1);
    expect(preview.result!.evidence).toEqual([]);
  });

  it('reports unknown tasks, conflicting references and duplicate records', () => {
    const p = packet();
    const lamp = lampRecord(p);
    const preview = previewResult(
      p,
      result(p, [
        lamp,
        lamp,
        { ...lamp, taskId: 'task-unknown' },
        { ...clockRecord(p), subject: { namespace: 'inventory', id: 'item-42' } },
        { ...lamp, taskId: 'task-other', comparables: [] },
      ]),
    );
    expect(preview.records.map((item) => [item.status, codes(item.diagnostics)])).toEqual([
      ['accepted', []],
      ['rejected', ['duplicate_record', 'duplicate_comparable_id', 'duplicate_comparable']],
      ['rejected', ['conflicting_reference', 'duplicate_comparable_id', 'duplicate_comparable']],
      ['rejected', ['conflicting_reference']],
      ['rejected', ['conflicting_reference']],
    ]);
  });

  it('handles duplicate and conflicting evidence', () => {
    const p = packet();
    const same = previewResult(p, result(p, [lampRecord(p)], { evidence: [evidence('ev-1'), evidence('ev-1')] }));
    expect(same.records[0]!.status).toBe('accepted');
    expect(codes(same.diagnostics)).toContain('duplicate_evidence');

    const relocated = previewResult(
      p,
      result(p, [lampRecord(p)], { evidence: [evidence('ev-1'), evidence('ev-2', { url: 'https://market.example.net/listings/ev-1' })] }),
    );
    expect(relocated.diagnostics.find((item) => item.code === 'duplicate_evidence')?.path).toEqual(['evidence', 1, 'url']);

    const conflicting = previewResult(
      p,
      result(p, [lampRecord(p)], { evidence: [evidence('ev-1'), evidence('ev-1', { title: 'Another page' })] }),
    );
    expect(codes(conflicting.diagnostics)).toContain('conflicting_evidence');
    expect(conflicting.records[0]!.status).toBe('rejected');
    expect(codes(conflicting.records[0]!.diagnostics)).toContain('invalid_evidence_reference');

    const missing = previewResult(p, result(p, [lampRecord(p)], { evidence: [evidence('ev-9', { retrievedAt: null })] }));
    expect(codes(missing.diagnostics)).toEqual(expect.arrayContaining(['retrieval_date_missing', 'unknown_evidence']));
  });

  it('keeps source facts and researcher claims apart', () => {
    const p = packet();
    const preview = (record: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      previewResult(p, result(p, [lampRecord(p, record)], extra)).records[0]!;

    const uncited = preview({ facts: [{ id: 'fact-1', key: 'sold.price', value: '45.00', evidenceIds: [] }] });
    expect(uncited.status).toBe('rejected');
    expect(uncited.diagnostics[0]!.path).toEqual(['records', 0, 'facts', 0, 'evidenceIds']);

    const confident = preview({ facts: [{ id: 'fact-1', key: 'sold.price', value: '45.00', evidenceIds: ['ev-1'], confidence: 0.9 }] });
    expect(codes(confident.diagnostics)).toEqual(['unrecognized_field']);

    const noteOnly = preview(
      { facts: [{ id: 'fact-1', key: 'demand', value: 'high', evidenceIds: ['note-1'] }], comparables: [] },
      { evidence: [{ id: 'note-1', kind: 'researcher_note', retrievedAt: null }] },
    );
    expect(codes(noteOnly.diagnostics)).toContain('fact_without_source');

    const bare = preview({ claims: [{ id: 'claim-1', key: 'demand', value: 'high' }] });
    expect(bare.status).toBe('accepted');
    expect(codes(bare.diagnostics)).toContain('unsupported_claim');
    expect(bare.record!.claims[0]!.confidence).toBeNull();

    const dangling = preview({ claims: [{ id: 'claim-1', key: 'x', value: 1, basis: { factIds: ['fact-9'], comparableIds: ['c-9'] } }] });
    expect(codes(dangling.diagnostics)).toEqual(['unknown_fact', 'unknown_comparable']);
  });

  it('flags unknown prices as information, and refuses a zero standing in for one', () => {
    const p = packet();
    const offer = soldComparable('offer-1', null, { saleType: 'best_offer' });
    const record = previewResult(p, result(p, [lampRecord(p, { comparables: [offer] })])).records[0]!;
    expect(record.status).toBe('accepted');
    expect(record.diagnostics.find((item) => item.code === 'unknown_sale_price')?.severity).toBe('info');
    expect(record.record!.comparables[0]!.price).toBeNull();

    const zeroed = soldComparable('offer-1', '0', { priceCertainty: 'unknown' });
    expect(previewResult(p, result(p, [lampRecord(p, { comparables: [zeroed] })])).records[0]!.status).toBe('rejected');
    const numeric = soldComparable('sold-1', 45 as unknown as string);
    expect(previewResult(p, result(p, [lampRecord(p, { comparables: [numeric] })])).records[0]!.diagnostics[0]!.message).toContain(
      'expected string',
    );
  });

  it('warns about comparables outside the task constraints and duplicate observations', () => {
    const p = packet();
    const euro = soldComparable('eur-1', '40.00', { currency: 'EUR' });
    const clock = clockRecord(p, { status: 'complete', comparables: [euro, { ...euro, id: 'eur-2' }] });
    const record = previewResult(p, result(p, [clock])).records[0]!;
    expect(record.status).toBe('accepted');
    expect(codes(record.diagnostics)).toEqual(
      expect.arrayContaining(['outside_constraints', 'duplicate_comparable']),
    );
    expect(record.diagnostics.find((item) => item.code === 'requested_sections_missing')).toMatchObject({
      severity: 'info',
      message: 'Requested but not provided: facts, claims, estimates, demand, liquidity, risks',
    });
  });

  it('treats a resubmission of the same work as identical and a changed one as a conflict', () => {
    const p = packet();
    const original = result(p, [lampRecord(p)]);
    const retried = { ...JSON.parse(JSON.stringify(original)), completedAt: '2026-09-16T09:30:00Z' };
    const changed = result(p, [lampRecord(p, { status: 'partial' })]);
    const first = previewResult(p, original);
    const second = previewResult(p, JSON.stringify(retried, null, 4));
    const third = previewResult(p, changed);
    const key = (preview: typeof first) => ({ resultId: preview.resultId!, resultHash: preview.resultHash! });
    expect(compareSubmissions(key(first), key(second))).toBe('identical');
    expect(compareSubmissions(key(first), key(third))).toBe('conflict');
    expect(compareSubmissions(key(first), { ...key(third), resultId: 'result-2' })).toBe('distinct');
    expect(resultContentHash('text')).toBeNull();
  });

  it('hashes the normalized document, so equivalent spellings and re-previews match', () => {
    const p = packet();
    const original = result(p, [lampRecord(p), clockRecord(p)]);
    const first = previewResult(p, original);
    const spelled = structuredClone(original) as Record<string, unknown> & { records: Record<string, unknown>[] };
    spelled.resultId = '  result-1 ';
    spelled.producedBy = null;
    spelled.records[1]!.risks = [];
    spelled.records[1]!.summary = null;
    spelled.records[1]!.status = 'not_found';
    const second = previewResult(p, spelled);
    expect(second.resultId).toBe('result-1');
    expect(second.resultHash).toBe(first.resultHash);
    expect(previewResult(p, first.result).resultHash).toBe(first.resultHash);
    expect(resultContentHash(original)).toBe(first.resultHash);
  });

  it('rejects unpaired surrogates and deep nesting as diagnostics, never exceptions', () => {
    const p = packet();
    const bad = previewResult(p, result(p, [lampRecord(p, { summary: 'Lamp \ud800' }), clockRecord(p)]));
    expect(bad.records.map((item) => item.status)).toEqual(['rejected', 'accepted']);
    expect(bad.records[0]!.diagnostics[0]!.path).toEqual(['records', 0, 'summary']);
    const text = JSON.stringify(result(p, [lampRecord(p)])).replace('"steady"', '"\\ud800"');
    expect(previewResult(p, text).records[0]!.status).toBe('rejected');
    const badEvidence = previewResult(p, result(p, [clockRecord(p)], { evidence: [evidence('ev-1', { title: '\ud800' })] }));
    expect(badEvidence.records[0]!.status).toBe('accepted');
    expect(badEvidence.resultHash).toBeNull();

    let deep: unknown = 1;
    for (let level = 0; level < 20_000; level += 1) deep = [deep];
    const deepResult = result(p, [lampRecord(p, { claims: [{ id: 'claim-1', key: 'k', value: deep }] })]);
    expect(codes(previewResult(p, deepResult).diagnostics)).toEqual(['input_too_deep']);
    expect(codes(previewResult(p, JSON.stringify(deepResult)).diagnostics)).toEqual(['input_too_deep']);
    expect(resultContentHash(deepResult)).toBeNull();
  });

  it('names unrecognized fields in the path, not the message', () => {
    const p = packet();
    const record = previewResult(p, result(p, [lampRecord(p, { 'synthetic-field-0001': 'x', other: 1 })])).records[0]!;
    expect(record.diagnostics.filter((item) => item.code === 'unrecognized_field')).toEqual([
      { severity: 'error', code: 'unrecognized_field', path: ['records', 0, 'synthetic-field-0001'], message: 'Unrecognized field' },
      { severity: 'error', code: 'unrecognized_field', path: ['records', 0, 'other'], message: 'Unrecognized field' },
    ]);
  });

  it('compares comparables only with those of accepted records', () => {
    const p = packet();
    const shared = soldComparable('sold-9', '50.00', { url: 'https://market.example.net/listings/9' });
    const preview = previewResult(
      p,
      result(p, [
        lampRecord(p, { taskId: 'task-missing', comparables: [shared] }),
        clockRecord(p, { comparables: [{ ...shared, id: 'sold-10' }] }),
      ]),
    );
    expect(preview.records.map((item) => item.status)).toEqual(['rejected', 'accepted']);
    expect(codes(preview.records[1]!.diagnostics)).not.toContain('duplicate_comparable');
    const twice = previewResult(p, result(p, [lampRecord(p, { comparables: [shared, { ...shared, id: 'sold-10' }] })]));
    const warning = twice.records[0]!.diagnostics.find((item) => item.code === 'duplicate_comparable')!;
    expect(warning).toEqual({
      severity: 'warning',
      code: 'duplicate_comparable',
      path: ['records', 0, 'comparables', 1],
      message: 'Looks like the same observation as an earlier comparable',
    });
  });
});
