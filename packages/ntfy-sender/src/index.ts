import {
  assertHeaderSafe,
  createHttpClient,
  kindFromStatus,
  ProviderError,
  type FetchLike,
  type HttpClient,
  type HttpResult,
  type ProviderErrorOptions,
  type RateBudget
} from '@formless63/provider-http';
import { z } from 'zod';

/**
 * Every failure of this package. `providerCode` is ntfy's numeric error code when the server
 * sent one. The server's error text is never kept: it can quote what was published.
 */
export class NtfyError extends ProviderError {
  constructor(options: Omit<ProviderErrorOptions, 'provider'>) {
    super({ ...options, provider: 'ntfy' });
  }
}

const PRIORITIES = { min: 1, low: 2, default: 3, high: 4, max: 5, urgent: 5 } as const;

/** 1 (min) to 5 (max), or ntfy's name for a level. */
export type NtfyPriority = 1 | 2 | 3 | 4 | 5 | keyof typeof PRIORITIES;

interface NtfyActionBase {
  label: string;
  /** Dismiss the notification after the action. */
  clear?: boolean;
}

/** Opens a web page or an app link. */
export interface NtfyViewAction extends NtfyActionBase {
  action: 'view';
  url: string;
}

/** Sends an Android broadcast intent. */
export interface NtfyBroadcastAction extends NtfyActionBase {
  action: 'broadcast';
  intent?: string;
  extras?: Record<string, string>;
}

/** Makes an HTTP request from the subscriber's device. ntfy's default method is POST. */
export interface NtfyHttpAction extends NtfyActionBase {
  action: 'http';
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Copies a value to the clipboard. */
export interface NtfyCopyAction extends NtfyActionBase {
  action: 'copy';
  value: string;
}

export type NtfyAction = NtfyViewAction | NtfyBroadcastAction | NtfyHttpAction | NtfyCopyAction;

export interface NtfySenderOptions {
  /** The server's root URL, e.g. `https://ntfy.example.com`. */
  baseUrl: string;
  /** Access token, sent only as `Authorization: Bearer`. */
  token?: string;
  fetch?: FetchLike;
  /** Default 15 000. */
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** No local limit unless one is given. */
  rateBudget?: RateBudget;
  allowLoopbackHttp?: boolean;
  /**
   * Permit `http:` to these hosts, e.g. `isPrivateHost` from `provider-http` for a LAN
   * server. The token and the message would then cross the network unencrypted.
   */
  allowHttpHost?: (hostname: string) => boolean;
}

export interface NtfyPublishOptions {
  title?: string;
  priority?: NtfyPriority;
  /** Tags that match an emoji short code are shown as that emoji. */
  tags?: readonly string[];
  /** Opened when the notification is tapped. Any absolute URI. */
  click?: string;
  /** The message is Markdown. */
  markdown?: boolean;
  /** Deliver later: a duration (`30m`), a Unix timestamp or another form ntfy accepts. */
  delay?: string;
  /** http or https URL of a JPEG or PNG. */
  icon?: string;
  /** http or https URL of a file to attach. */
  attach?: string;
  /** File name shown for `attach`. */
  filename?: string;
  /** At most three. */
  actions?: readonly NtfyAction[];
  signal?: AbortSignal;
}

/** What the server said about the published message. Null means it did not say. */
export interface NtfyPublished {
  id: string | null;
  /** Unix time in seconds. */
  time: number | null;
  topic: string | null;
}

/** Publishes one message. `message` may be empty when there is a title. */
export type NtfyPublish = (topic: string, message: string, options?: NtfyPublishOptions) => Promise<NtfyPublished>;

const TOPIC = /^[-_A-Za-z0-9]{1,64}$/;
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const line = z.string().refine((value) => value.trim() !== '' && !CONTROL.test(value));
const uri = line.refine((value) => URL.canParse(value));
const webUrl = uri.refine((value) => /^https?:\/\//i.test(value));
const strings = z.record(z.string(), z.string());
const actionBase = { label: line, clear: z.boolean().optional() };
const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...actionBase, action: z.literal('view'), url: uri }),
  z.strictObject({ ...actionBase, action: z.literal('broadcast'), intent: line.optional(), extras: strings.optional() }),
  z.strictObject({
    ...actionBase,
    action: z.literal('http'),
    url: webUrl,
    method: line.optional(),
    headers: strings.optional(),
    body: z.string().optional()
  }),
  z.strictObject({ ...actionBase, action: z.literal('copy'), value: z.string().min(1) })
]);

const fieldsSchema = z.strictObject({
  title: line.optional(),
  priority: z
    .union([z.int().min(1).max(5), z.enum(['min', 'low', 'default', 'high', 'max', 'urgent'])])
    .optional(),
  // The server joins tags with commas, so a comma would split one tag in two.
  tags: z.array(line.refine((value) => !value.includes(','))).optional(),
  click: uri.optional(),
  markdown: z.boolean().optional(),
  delay: line.optional(),
  icon: webUrl.optional(),
  attach: webUrl.optional(),
  filename: line.optional(),
  actions: z.array(actionSchema).max(3).optional()
});

const publishedSchema = z.object({
  id: z.string().nullish(),
  time: z.number().int().nullish(),
  topic: z.string().nullish()
});
const refusalSchema = z.object({ code: z.int().positive() });

const OPERATION = 'messages.publish';

function invalid(message: string): NtfyError {
  return new NtfyError({ kind: 'invalid_input', message, operation: OPERATION });
}

/** The JSON body, or a refusal that names the bad field and never its value. */
function publishBody(topic: string, message: string, fields: unknown): Record<string, unknown> {
  if (typeof topic !== 'string' || !TOPIC.test(topic)) {
    throw invalid('an ntfy topic is 1 to 64 letters, digits, underscores or dashes');
  }
  if (typeof message !== 'string') throw invalid('the ntfy message must be a string');
  const parsed = fieldsSchema.safeParse(fields);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    throw invalid(
      typeof field === 'string'
        ? `the ntfy ${field} option is not valid`
        : 'the ntfy publish options hold an unknown field or are not an object'
    );
  }
  const { priority, tags, ...rest } = parsed.data;
  const blank = message.trim() === '';
  if (blank && rest.title === undefined) throw invalid('an ntfy publish needs a message or a title');
  return {
    topic,
    ...(blank ? {} : { message }),
    ...rest,
    ...(priority === undefined ? {} : { priority: typeof priority === 'number' ? priority : PRIORITIES[priority] }),
    ...(tags?.length ? { tags } : {})
  };
}

function refusalCode(result: HttpResult): string | null {
  try {
    const parsed = refusalSchema.safeParse(JSON.parse(result.text));
    return parsed.success ? String(parsed.data.code) : null;
  } catch {
    return null;
  }
}

/**
 * Makes a `publish` function for one ntfy server. It sends one `POST` of JSON to the server root
 * per call and never retries.
 */
export function createNtfySender(options: NtfySenderOptions): NtfyPublish {
  let http: HttpClient;
  try {
    const token = options.token === undefined ? null : assertHeaderSafe('ntfy', 'access token', options.token);
    if (token !== null && !/^[\x21-\x7e]+$/.test(token)) {
      throw new NtfyError({ kind: 'invalid_input', message: 'the ntfy access token is missing or malformed' });
    }
    http = createHttpClient({
      provider: 'ntfy',
      baseUrl: options.baseUrl,
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
      ...(options.allowHttpHost ? { allowHttpHost: options.allowHttpHost } : {}),
      headers: { accept: 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      secrets: token === null ? [] : [token],
      timeoutMs: options.timeoutMs ?? 15_000,
      createError: (input) => new NtfyError(input),
      ...(options.rateBudget ? { rateBudget: options.rateBudget } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes })
    });
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof NtfyError)) {
      throw new NtfyError({ kind: error.kind, message: error.message });
    }
    throw error;
  }

  return async (topic, message, publishOptions = {}) => {
    const { signal, ...fields } = publishOptions;
    const result = await http.request({
      operation: OPERATION,
      method: 'POST',
      path: '/',
      json: publishBody(topic, message, fields),
      ...(signal ? { signal } : {})
    });
    if (result.status < 200 || result.status >= 300) {
      const code = refusalCode(result);
      throw new NtfyError({
        kind: kindFromStatus(result.status),
        message: `ntfy refused the publish (HTTP ${result.status}${code ? `, ntfy error ${code}` : ''})`,
        status: result.status,
        operation: OPERATION,
        providerCode: code,
        retryAfterMs: result.retryAfterMs
      });
    }
    const parsed = publishedSchema.safeParse(result.json());
    if (!parsed.success) {
      throw new NtfyError({
        kind: 'invalid_response',
        message: 'ntfy answered the publish with an unexpected shape',
        status: result.status,
        operation: OPERATION
      });
    }
    const { id, time, topic: published } = parsed.data;
    return { id: id ?? null, time: time ?? null, topic: published ?? null };
  };
}
