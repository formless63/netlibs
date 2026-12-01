import { describe, expect, it } from 'bun:test';

import {
  FaxInputError,
  normalizeFaxNumber,
  prepareFax,
  submitFax,
  type FaxDraft,
  type FaxTransport
} from '../src/index.ts';

const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
const draft: FaxDraft = {
  to: '(518) 474-1418',
  documents: [{ filename: 'form.pdf', contentType: 'application/pdf', bytes }],
  cover: { from: 'Example LLC', subject: 'Filing', confidential: true }
};

describe('fax number normalization', () => {
  it('handles E.164 and explicitly configured North American numbers', () => {
    expect(normalizeFaxNumber('+1 (518) 474-1418')).toBe('+15184741418');
    expect(normalizeFaxNumber('518-474-1418', '1')).toBe('+15184741418');
    expect(normalizeFaxNumber('1-518-474-1418', '1')).toBe('+15184741418');
    expect(normalizeFaxNumber('+442079460001')).toBe('+442079460001');
  });

  it('rejects ambiguous numbers, extensions and injection strings without echoing them', () => {
    for (const number of ['5184741418', '+000', '+1 518 474 1418 ext 4', '1\r\nAction: Login']) {
      let error: unknown;
      try { normalizeFaxNumber(number); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(FaxInputError);
      expect((error as Error).message).not.toContain(number);
    }
    expect(() => normalizeFaxNumber('02079460001', '44')).toThrow(FaxInputError);
  });
});

describe('prepareFax', () => {
  it('validates a draft, preserves document order and keeps bytes in memory', () => {
    const prepared = prepareFax(draft, { defaultCountryCallingCode: '1', maxDocuments: 2, maxTotalBytes: 4 });
    expect(prepared.to).toBe('+15184741418');
    expect(prepared.documents[0]?.bytes).toBe(bytes);
    expect(prepared.cover).toEqual({ from: 'Example LLC', subject: 'Filing', confidential: true });
    expect(draft.to).toBe('(518) 474-1418');
  });

  it('rejects invalid documents and bounded-size violations', () => {
    expect(() => prepareFax({ ...draft, documents: [] }, { defaultCountryCallingCode: '1' })).toThrow(FaxInputError);
    expect(() => prepareFax({ ...draft, documents: [{ ...draft.documents[0]!, filename: '../secret.pdf' }] }, { defaultCountryCallingCode: '1' })).toThrow(FaxInputError);
    expect(() => prepareFax(draft, { defaultCountryCallingCode: '1', maxDocuments: 0 })).toThrow(FaxInputError);
    expect(() => prepareFax(draft, { defaultCountryCallingCode: '1', maxTotalBytes: 3 })).toThrow(FaxInputError);
    expect(() => prepareFax({ ...draft, cover: { from: ' ', subject: 'secret' } }, { defaultCountryCallingCode: '1' })).toThrow(FaxInputError);
    expect(() => prepareFax({ ...draft, cover: { from: 'Example\nLLC' } }, { defaultCountryCallingCode: '1' })).toThrow(FaxInputError);
    expect(prepareFax({ ...draft, cover: { from: 'Example LLC', message: 'Line 1\nLine 2' } }, { defaultCountryCallingCode: '1' }).cover?.message).toBe('Line 1\nLine 2');
  });

  it('does not include sensitive input in errors', () => {
    const filename = 'private-contract.pdf';
    try {
      prepareFax({ ...draft, documents: [{ filename, contentType: 'application/pdf', bytes: new Uint8Array() }] }, { defaultCountryCallingCode: '1' });
      throw new Error('unexpected success');
    } catch (error) {
      expect(error).toBeInstanceOf(FaxInputError);
      expect((error as Error).message).not.toContain(filename);
    }
  });
});

describe('submitFax', () => {
  it('submits once to an injected transport, with a status suitable for tracking', async () => {
    const received: string[] = [];
    const transport: FaxTransport = {
      id: 'fake',
      availability: async () => ({ available: true }),
      send: async (fax) => {
        received.push(fax.to);
        return { id: 'job-1', state: 'queued', pagesSent: null };
      },
      getStatus: async () => ({ id: 'job-1', state: 'sent', pagesSent: 1 })
    };
    const result = await submitFax(transport, draft, { defaultCountryCallingCode: '1' });
    expect(result).toEqual({ id: 'job-1', state: 'queued', pagesSent: null });
    expect(received).toEqual(['+15184741418']);
    expect(await transport.getStatus(result.id)).toEqual({ id: 'job-1', state: 'sent', pagesSent: 1 });
  });
});
