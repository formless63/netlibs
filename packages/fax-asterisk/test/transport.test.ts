import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { prepareFax } from '@formless63/fax';
import { AmiError, type AmiConnection, type AmiHeaders, type AmiMessage } from '@formless63/ami-asterisk';

import {
  AsteriskFaxError,
  AsteriskFaxTransport,
  createLocalTiffStager,
  mobileChannel,
  type FaxFileStager
} from '../src/index.ts';

function sampleTiff(): Uint8Array {
  const bytes = new Uint8Array(8 + 2 + 3 * 12 + 4);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x49; bytes[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, 3, true);
  for (const [index, tag, value] of [[0, 256, 1728], [1, 258, 1], [2, 259, 4]] as const) {
    const at = 10 + index * 12;
    view.setUint16(at, tag, true);
    view.setUint16(at + 2, 3, true);
    view.setUint32(at + 4, 1, true);
    view.setUint16(at + 8, value, true);
  }
  return bytes;
}

const tiff = sampleTiff();
const fax = prepareFax({ to: '+15185550142', documents: [{ filename: 'doc.tif', contentType: 'image/tiff', bytes: tiff }] });

class FakeAmi implements AmiConnection {
  readonly actions: { name: string; headers: AmiHeaders }[] = [];
  readonly listeners = new Set<(event: AmiMessage) => void>();
  response: AmiMessage = { Response: 'Success' };
  failure: Error | undefined;

  async action(name: string, headers: AmiHeaders = []): Promise<AmiMessage> {
    this.actions.push({ name, headers });
    if (this.failure) throw this.failure;
    return this.response;
  }
  subscribe(listener: (event: AmiMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: AmiMessage): void {
    for (const listener of this.listeners) listener(event);
  }
}

function staged(paths = ['/tmp/netlibs-fax-test/001.tif']): { stager: FaxFileStager; cleaned: () => number } {
  let cleanups = 0;
  return {
    stager: { stage: async () => ({ paths, cleanup: async () => { cleanups++; } }) },
    cleaned: () => cleanups
  };
}

function waitForCleanup(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Asterisk fax transport', () => {
  it('originates once, passes distinct Variable headers and waits for explicit fax success', async () => {
    const ami = new FakeAmi();
    const files = staged();
    const transport = new AsteriskFaxTransport({ ami, stager: files.stager, channelForNumber: mobileChannel('phone') });
    const initial = await transport.send(fax);
    expect(initial.state).toBe('queued');
    const request = ami.actions[0]!;
    expect(request.name).toBe('Originate');
    expect(request.headers.filter(([name]) => name === 'Variable')).toEqual([
      ['Variable', `NETLIBS_FAX_ID=${initial.id}`],
      ['Variable', 'NETLIBS_FAX_FILES=/tmp/netlibs-fax-test/001.tif']
    ]);
    expect(request.headers).toContainEqual(['Channel', 'Mobile/phone/15185550142']);
    expect(request.headers).toContainEqual(['ChannelId', `netlibs-${initial.id}`]);
    ami.emit({ Event: 'OriginateResponse', ActionID: initial.id, Response: 'Success' });
    expect((await transport.getStatus(initial.id)).state).toBe('dialing');
    ami.emit({ Event: 'FAXStatus', Uniqueid: `netlibs-${initial.id}`, Operation: 'send', Status: 'Transmitting' });
    expect((await transport.getStatus(initial.id)).state).toBe('sending');
    ami.emit({ Event: 'SendFAX', Uniqueid: `netlibs-${initial.id}`, PagesTransferred: '1' });
    expect((await transport.getStatus(initial.id)).state).not.toBe('sent');
    ami.emit({ Event: 'UserEvent', UserEvent: 'NetlibsFaxResult', JobId: 'unrelated', Status: 'SUCCESS', Pages: '8' });
    expect((await transport.getStatus(initial.id)).state).toBe('sending');
    ami.emit({ Event: 'UserEvent', UserEvent: 'NetlibsFaxResult', JobId: initial.id, Status: 'SUCCESS', Pages: '2' });
    expect(await transport.getStatus(initial.id)).toEqual({ id: initial.id, state: 'sent', pagesSent: 2 });
    ami.emit({ Event: 'UserEvent', UserEvent: 'NetlibsFaxResult', JobId: initial.id, Status: 'FAILURE', Pages: '0' });
    await waitForCleanup();
    expect(files.cleaned()).toBe(1);
    expect(transport.release(initial.id)).toBe(true);
    await expect(transport.getStatus(initial.id)).rejects.toMatchObject({ code: 'job_not_found' });
    transport.close();
    expect(ami.listeners.size).toBe(0);
    expect(await transport.availability()).toEqual({ available: false, reasonCode: 'transport_closed' });
    await expect(transport.send(fax)).rejects.toBeInstanceOf(AsteriskFaxError);
  });

  it('reports a rejected originate and an explicit failure as failed, with cleanup', async () => {
    const ami = new FakeAmi();
    const files = staged();
    ami.response = { Response: 'Error', Message: 'sensitive info should not be surfaced' };
    const transport = new AsteriskFaxTransport({ ami, stager: files.stager, channelForNumber: mobileChannel('phone') });
    const result = await transport.send(fax);
    expect(result).toEqual({ id: result.id, state: 'failed', pagesSent: null, errorCode: 'originate_rejected' });
    await waitForCleanup();
    expect(files.cleaned()).toBe(1);
    ami.response = { Response: 'Success' };
    const second = await transport.send(fax);
    ami.emit({ Event: 'OriginateResponse', ActionID: second.id, Response: 'Failure' });
    expect((await transport.getStatus(second.id)).errorCode).toBe('call_failed');
    await waitForCleanup();
    expect(files.cleaned()).toBe(2);
  });

  it('does not retry or delete the file if submission outcome is uncertain', async () => {
    const ami = new FakeAmi();
    const files = staged();
    ami.failure = new AmiError('connection_failed');
    const transport = new AsteriskFaxTransport({ ami, stager: files.stager, channelForNumber: mobileChannel('phone') });
    const result = await transport.send(fax);
    expect(result.state).toBe('queued');
    expect(result.errorCode).toBe('submission_unconfirmed');
    expect(ami.actions).toHaveLength(1);
    expect(files.cleaned()).toBe(0);
    expect(transport.release(result.id)).toBe(false);
  });

  it('rejects unsafe dialstrings and staged filenames before submitting', async () => {
    const ami = new FakeAmi();
    expect(() => mobileChannel('phone\r\nAction: Command')).toThrow(AsteriskFaxError);
    const badChannel = new AsteriskFaxTransport({
      ami, stager: staged().stager, channelForNumber: () => 'Mobile/phone/123\r\nAction: Command'
    });
    await expect(badChannel.send(fax)).rejects.toBeInstanceOf(AsteriskFaxError);
    const files = staged(['/tmp/a.tif\r\nAction: Command']);
    const badPath = new AsteriskFaxTransport({ ami, stager: files.stager, channelForNumber: mobileChannel('phone') });
    await expect(badPath.send(fax)).rejects.toBeInstanceOf(AsteriskFaxError);
    expect(ami.actions).toHaveLength(0);
    expect(files.cleaned()).toBe(1);
  });

  it('checks AMI reachability but does not claim phone availability', async () => {
    const ami = new FakeAmi();
    const transport = new AsteriskFaxTransport({ ami, stager: staged().stager, channelForNumber: mobileChannel('phone') });
    expect(await transport.availability()).toEqual({ available: true });
    ami.failure = new AmiError('not_connected');
    expect(await transport.availability()).toEqual({ available: false, reasonCode: 'asterisk_unavailable' });
  });
});

describe('local TIFF/F staging', () => {
  let directory: string | undefined;
  afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = undefined; });
  it('writes opaque 0600 TIFF files, then removes only its private staging directory', async () => {
    directory = await mkdtemp(join(tmpdir(), 'netlibs-fax-stager-test-'));
    const stager = createLocalTiffStager({ directory });
    const files = await stager.stage(fax, 'ignored-id');
    expect(files.paths).toHaveLength(1);
    expect(await readFile(files.paths[0]!)).toEqual(Buffer.from(tiff));
    expect((await stat(files.paths[0]!)).mode & 0o777).toBe(0o600);
    expect((await stat(join(files.paths[0]!, '..'))).mode & 0o777).toBe(0o700);
    await files.cleanup();
    await expect(stat(files.paths[0]!)).rejects.toThrow();
    expect((await stat(directory)).isDirectory()).toBe(true);
  });
  it('requires conversion before transmitting PDFs or cover metadata', async () => {
    directory = await mkdtemp(join(tmpdir(), 'netlibs-fax-stager-test-'));
    const stager = createLocalTiffStager({ directory });
    const pdf = prepareFax({ to: fax.to, documents: [{ filename: 'private.pdf', contentType: 'application/pdf', bytes: new Uint8Array([1]) }] });
    await expect(stager.stage(pdf, '1')).rejects.toBeInstanceOf(AsteriskFaxError);
    await expect(stager.stage({ ...fax, cover: { from: 'ACME' } }, '2')).rejects.toBeInstanceOf(AsteriskFaxError);
    const invalidTiff = prepareFax({ to: fax.to, documents: [{ filename: 'bad.tif', contentType: 'image/tiff', bytes: new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]) }] });
    await expect(stager.stage(invalidTiff, '3')).rejects.toMatchObject({ code: 'unsupported_document' });
  });
});
