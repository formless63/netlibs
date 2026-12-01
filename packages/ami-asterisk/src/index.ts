import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';

/** AMI allows repeated headers, notably Originate's Variable headers. */
export type AmiHeaders = readonly (readonly [name: string, value: string])[];
export type AmiMessage = Readonly<Record<string, string>>;

export interface AmiConnection {
  action(name: string, headers?: AmiHeaders, options?: { signal?: AbortSignal }): Promise<AmiMessage>;
  subscribe(listener: (event: AmiMessage) => void): () => void;
}

export type AmiErrorCode =
  | 'invalid_configuration'
  | 'insecure_remote'
  | 'not_connected'
  | 'connection_failed'
  | 'authentication_failed'
  | 'protocol_error'
  | 'action_timeout'
  | 'action_aborted'
  | 'action_rejected';

/** Never includes credentials, phone numbers, AMI messages or document paths. */
export class AmiError extends Error {
  override readonly name = 'AmiError';
  readonly code: AmiErrorCode;
  constructor(code: AmiErrorCode) {
    super(`Asterisk AMI error (${code})`);
    this.code = code;
  }
}

export interface AmiTcpOptions {
  readonly username: string;
  readonly secret: string;
  /** Plaintext AMI is deliberately restricted to loopback. Use an SSH tunnel for remote hosts. */
  readonly host?: string;
  readonly port?: number;
  readonly timeoutMs?: number;
}

interface Pending {
  readonly resolve: (value: AmiMessage) => void;
  readonly reject: (error: AmiError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly signal?: AbortSignal;
  readonly abort?: () => void;
}

function safeValue(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 8_192 && !/[\r\n\x00]/.test(value);
}

function validHeaders(name: string, headers: AmiHeaders): boolean {
  return /^[A-Za-z][A-Za-z0-9]*$/.test(name) &&
    headers.every(([key, value]) => key.toLowerCase() !== 'action' &&
      /^[A-Za-z][A-Za-z0-9]*$/.test(key) && safeValue(value));
}

/** Minimal AMI TCP client: no reconnects, command execution or automatic retries. */
export class AmiTcpClient implements AmiConnection {
  readonly #options: Required<AmiTcpOptions>;
  readonly #pending = new Map<string, Pending>();
  readonly #listeners = new Set<(event: AmiMessage) => void>();
  #socket: Socket | undefined;
  #buffer = '';
  #connected = false;

  constructor(options: AmiTcpOptions) {
    if (!['127.0.0.1', '::1', 'localhost'].includes(options.host ?? '127.0.0.1')) {
      throw new AmiError('insecure_remote');
    }
    if (!safeValue(options.username) || !safeValue(options.secret) ||
      !options.username || !options.secret ||
      !Number.isSafeInteger(options.port ?? 5038) || (options.port ?? 5038) < 1 ||
      (options.port ?? 5038) > 65_535 ||
      !Number.isSafeInteger(options.timeoutMs ?? 10_000) || (options.timeoutMs ?? 10_000) < 1 ||
      (options.timeoutMs ?? 10_000) > 300_000) {
      throw new AmiError('invalid_configuration');
    }
    this.#options = {
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 5038,
      username: options.username,
      secret: options.secret,
      timeoutMs: options.timeoutMs ?? 10_000
    };
  }

  async connect(): Promise<void> {
    if (this.#socket) throw new AmiError('invalid_configuration');
    const socket = createConnection({ host: this.#options.host, port: this.#options.port });
    this.#socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.#handleData(chunk));
    socket.on('close', () => this.#disconnect());
    socket.on('error', () => this.#disconnect());
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new AmiError('connection_failed')), this.#options.timeoutMs);
        socket.once('connect', () => { clearTimeout(timer); resolve(); });
        socket.once('error', () => { clearTimeout(timer); reject(new AmiError('connection_failed')); });
      });
      const response = await this.#send('Login', [
        ['Username', this.#options.username], ['Secret', this.#options.secret], ['Events', 'on']
      ]);
      if (response.Response !== 'Success') throw new AmiError('authentication_failed');
      this.#connected = true;
    } catch (error) {
      socket.destroy();
      throw error instanceof AmiError ? error : new AmiError('connection_failed');
    }
  }

  action(name: string, headers: AmiHeaders = [], options: { signal?: AbortSignal } = {}): Promise<AmiMessage> {
    if (!this.#connected) return Promise.reject(new AmiError('not_connected'));
    return this.#send(name, headers, options);
  }

  subscribe(listener: (event: AmiMessage) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    this.#socket?.destroy();
    this.#disconnect();
  }

  async #send(name: string, headers: AmiHeaders, options: { signal?: AbortSignal } = {}): Promise<AmiMessage> {
    const socket = this.#socket;
    if (!socket || socket.destroyed) throw new AmiError('not_connected');
    if (!validHeaders(name, headers)) throw new AmiError('protocol_error');
    if (options.signal?.aborted) throw new AmiError('action_aborted');
    const specifiedIds = headers.filter(([key]) => key.toLowerCase() === 'actionid');
    if (specifiedIds.length > 1) throw new AmiError('protocol_error');
    const actionId = specifiedIds[0]?.[1] ?? randomUUID();
    if (!actionId || this.#pending.has(actionId)) throw new AmiError('protocol_error');
    const filtered = headers.filter(([key]) => key.toLowerCase() !== 'actionid');
    const payload = [`Action: ${name}`, `ActionID: ${actionId}`, ...filtered.map(([key, value]) => `${key}: ${value}`), '', ''].join('\r\n');

    return await new Promise<AmiMessage>((resolve, reject) => {
      const timer = setTimeout(() => this.#fail(actionId, new AmiError('action_timeout')), this.#options.timeoutMs);
      const abort = () => this.#fail(actionId, new AmiError('action_aborted'));
      const pending: Pending = {
        resolve, reject, timer,
        ...(options.signal ? { signal: options.signal, abort } : {})
      };
      this.#pending.set(actionId, pending);
      options.signal?.addEventListener('abort', abort, { once: true });
      socket.write(payload, (error) => {
        if (error) this.#fail(actionId, new AmiError('connection_failed'));
      });
    });
  }

  #finish(actionId: string, response: AmiMessage): void {
    const pending = this.#pending.get(actionId);
    if (!pending) return;
    this.#pending.delete(actionId);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abort) pending.signal.removeEventListener('abort', pending.abort);
    pending.resolve(response);
  }

  #fail(actionId: string, error: AmiError): void {
    const pending = this.#pending.get(actionId);
    if (!pending) return;
    this.#pending.delete(actionId);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abort) pending.signal.removeEventListener('abort', pending.abort);
    pending.reject(error);
  }

  #disconnect(): void {
    this.#connected = false;
    for (const id of this.#pending.keys()) this.#fail(id, new AmiError('connection_failed'));
    this.#socket = undefined;
    this.#buffer = '';
  }

  #handleData(chunk: string): void {
    this.#buffer += chunk;
    // AMI starts with a one-line banner that is not a normal framed message.
    if (this.#buffer.startsWith('Asterisk Call Manager/')) {
      const end = this.#buffer.indexOf('\n');
      if (end === -1) return;
      this.#buffer = this.#buffer.slice(end + 1);
    }
    if (this.#buffer.length > 1_048_576) {
      this.#socket?.destroy(new AmiError('protocol_error'));
      return;
    }
    while (true) {
      const match = /\r?\n\r?\n/.exec(this.#buffer);
      if (!match) break;
      const raw = this.#buffer.slice(0, match.index);
      this.#buffer = this.#buffer.slice(match.index + match[0].length);
      const result: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const line of raw.split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const key = line.slice(0, colon);
        if (/^[A-Za-z][A-Za-z0-9]*$/.test(key)) result[key] = line.slice(colon + 1).trimStart();
      }
      if (result.Response && result.ActionID) this.#finish(result.ActionID, result);
      if (result.Event) {
        for (const listener of this.#listeners) {
          try { listener(result); } catch { /* one observer cannot break the AMI socket */ }
        }
      }
    }
  }
}
