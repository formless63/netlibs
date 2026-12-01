import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

import { normalizeFaxNumber, prepareFax, type FaxAvailability, type FaxRequestOptions, type FaxStatus, type FaxTransport, type PreparedFax } from '@formless63/fax';

export { AmiError, AmiTcpClient, type AmiConnection, type AmiHeaders, type AmiMessage, type AmiTcpOptions } from './ami.js';
export { createLocalTiffStager, type LocalTiffStagerOptions } from './stager.js';

import { AmiError, type AmiConnection, type AmiMessage } from './ami.js';

export type AsteriskFaxErrorCode = 'invalid_configuration' | 'invalid_staged_files' | 'unsupported_document' | 'job_not_found';

/** Errors deliberately contain no customer data, dialed numbers or document paths. */
export class AsteriskFaxError extends Error {
  override readonly name = 'AsteriskFaxError';
  readonly code: AsteriskFaxErrorCode;
  constructor(code: AsteriskFaxErrorCode) {
    super(`Asterisk fax error (${code})`);
    this.code = code;
  }
}

/** Asterisk must be able to read these TIFF/F files until the call finishes. */
export interface StagedFaxFiles {
  readonly paths: readonly string[];
  readonly cleanup: () => Promise<void>;
}

export interface FaxFileStager {
  /** Converts cover/PDF material where supported, or rejects it explicitly. */
  stage(fax: PreparedFax, jobId: string): Promise<StagedFaxFiles>;
}

export interface AsteriskFaxOptions {
  readonly ami: AmiConnection;
  readonly stager: FaxFileStager;
  /** Dialed channel (e.g. Mobile/pixel/15184741418), derived only from a validated destination. */
  readonly channelForNumber: (e164: string) => string;
  /** Must match the result-reporting dialplan documented in this package. */
  readonly context?: string;
  readonly extension?: string;
  readonly priority?: number;
  readonly dialTimeoutMs?: number;
  /** Optional callback only for cleanup diagnostics; never receives file paths or errors. */
  readonly onCleanupFailure?: (jobId: string) => void;
}

interface Job {
  status: FaxStatus;
  readonly cleanup: () => Promise<void>;
  terminal: boolean;
}

const SAFE_DIALPLAN_NAME = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_CHANNEL = /^[A-Za-z][A-Za-z0-9_]*\/[A-Za-z0-9_.+@\/-]{1,200}$/;
const SAFE_PATH = /^\/[A-Za-z0-9_./-]+$/;

/** chan_mobile expects Mobile/device/number, with no plus sign in the dialed digits. */
export function mobileChannel(device: string): (e164: string) => string {
  if (!SAFE_DIALPLAN_NAME.test(device)) throw new AsteriskFaxError('invalid_configuration');
  return (number) => `Mobile/${device}/${normalizeFaxNumber(number).slice(1)}`;
}

/**
 * Outbound AMI Originate + SendFAX transport. Requires a cooperating dialplan
 * that sends UserEvent(NetlibsFaxResult,...) with the actual FAXSTATUS.
 *
 * Status is process-local: callers must persist final results themselves.
 */
export class AsteriskFaxTransport implements FaxTransport {
  readonly id = 'asterisk';
  readonly #options: Required<Pick<AsteriskFaxOptions, 'context' | 'extension' | 'priority' | 'dialTimeoutMs'>> & AsteriskFaxOptions;
  readonly #jobs = new Map<string, Job>();
  readonly #unsubscribe: () => void;
  #closed = false;

  constructor(options: AsteriskFaxOptions) {
    const context = options.context ?? 'netlibs-fax';
    const extension = options.extension ?? 's';
    const priority = options.priority ?? 1;
    const dialTimeoutMs = options.dialTimeoutMs ?? 30_000;
    if (!SAFE_DIALPLAN_NAME.test(context) || !SAFE_DIALPLAN_NAME.test(extension) ||
      !Number.isSafeInteger(priority) || priority < 1 ||
      !Number.isSafeInteger(dialTimeoutMs) || dialTimeoutMs < 1 || dialTimeoutMs > 300_000) {
      throw new AsteriskFaxError('invalid_configuration');
    }
    this.#options = { ...options, context, extension, priority, dialTimeoutMs };
    this.#unsubscribe = options.ami.subscribe((event) => this.#event(event));
  }

  async availability(options: FaxRequestOptions = {}): Promise<FaxAvailability> {
    // PBX reachability does NOT prove a Bluetooth phone is connected or a call is possible.
    if (this.#closed) return { available: false, reasonCode: 'transport_closed' };
    try {
      const response = await this.#options.ami.action('Ping', [], options);
      return response.Response === 'Success' ? { available: true } : { available: false, reasonCode: 'asterisk_unavailable' };
    } catch {
      return { available: false, reasonCode: 'asterisk_unavailable' };
    }
  }

  async send(fax: PreparedFax, options: FaxRequestOptions = {}): Promise<FaxStatus> {
    if (this.#closed) throw new AsteriskFaxError('invalid_configuration');
    if (options.signal?.aborted) throw new AmiError('action_aborted');
    const validated = prepareFax(fax);
    const channel = this.#options.channelForNumber(validated.to);
    if (typeof channel !== 'string' || !SAFE_CHANNEL.test(channel)) throw new AsteriskFaxError('invalid_configuration');
    const id = randomUUID();
    const staged = await this.#options.stager.stage(validated, id);
    if (staged.paths.length === 0 || staged.paths.some((path) => !isAbsolute(path) || !SAFE_PATH.test(path))) {
      try { await staged.cleanup(); } catch { /* invalid paths remain a configuration error */ }
      throw new AsteriskFaxError('invalid_staged_files');
    }
    const job: Job = {
      status: { id, state: 'queued', pagesSent: null },
      cleanup: staged.cleanup,
      terminal: false
    };
    this.#jobs.set(id, job);
    try {
      const response = await this.#options.ami.action('Originate', [
        ['ActionID', id],
        ['Channel', channel],
        ['Context', this.#options.context],
        ['Exten', this.#options.extension],
        ['Priority', String(this.#options.priority)],
        ['Timeout', String(this.#options.dialTimeoutMs)],
        ['Async', 'true'],
        ['ChannelId', `netlibs-${id}`],
        ['Variable', `NETLIBS_FAX_ID=${id}`],
        ['Variable', `NETLIBS_FAX_FILES=${staged.paths.join('&')}`]
      ], options);
      if (response.Response !== 'Success') this.#finish(id, 'failed', 'originate_rejected');
    } catch (error) {
      // The call might have been accepted before the AMI response was lost.
      // Never retry or delete its files automatically in this ambiguous state.
      if (!job.terminal) {
        if (error instanceof AmiError && (error.code === 'not_connected' ||
          error.code === 'protocol_error')) {
          this.#finish(id, 'failed', 'not_submitted');
        } else {
          job.status = { ...job.status, errorCode: 'submission_unconfirmed' };
        }
      }
    }
    return job.status;
  }

  async getStatus(id: string): Promise<FaxStatus> {
    const job = this.#jobs.get(id);
    if (!job) throw new AsteriskFaxError('job_not_found');
    return job.status;
  }

  /** Remove only a completed job's in-memory status; it cannot abort a call. */
  release(id: string): boolean {
    const job = this.#jobs.get(id);
    if (!job || !job.terminal) return false;
    return this.#jobs.delete(id);
  }

  /** Stops listening; does not cancel ongoing calls or remove their files. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe();
  }

  #event(event: AmiMessage): void {
    if (event.Event === 'OriginateResponse') {
      const id = event.ActionID ?? (event.Uniqueid?.startsWith('netlibs-') ? event.Uniqueid.slice(8) : undefined);
      if (!id) return;
      const job = this.#jobs.get(id);
      if (!job || job.terminal) return;
      if (event.Response === 'Failure') this.#finish(id, 'failed', 'call_failed');
      else if (event.Response === 'Success') job.status = { id, state: 'dialing', pagesSent: null };
    }
    if (event.Event === 'FAXStatus' && event.Operation === 'send') {
      const id = event.Uniqueid?.startsWith('netlibs-') ? event.Uniqueid.slice(8) : undefined;
      const job = id ? this.#jobs.get(id) : undefined;
      if (job && !job.terminal) job.status = { id: id!, state: 'sending', pagesSent: null };
    }
    if (event.Event === 'UserEvent' && event.UserEvent === 'NetlibsFaxResult') {
      const id = event.JobId;
      if (!id || !this.#jobs.has(id)) return;
      if (event.Status === 'SUCCESS') this.#finish(id, 'sent', undefined, event.Pages);
      else this.#finish(id, 'failed', 'fax_failed', event.Pages);
    }
    // The SendFAX AMI event signals completion, but has no success field.
    // Never mark a job "sent" based on SendFAX or OriginateResponse alone.
  }

  #finish(id: string, state: 'sent' | 'failed', errorCode?: string, pages?: string): void {
    const job = this.#jobs.get(id);
    if (!job || job.terminal) return;
    job.terminal = true;
    const count = pages !== undefined && /^\d{1,6}$/.test(pages) ? Number(pages) : null;
    job.status = { id, state, pagesSent: count, ...(errorCode ? { errorCode } : {}) };
    void job.cleanup().catch(() => {
      try { this.#options.onCleanupFailure?.(id); } catch { /* callbacks cannot affect call status */ }
    });
  }
}
