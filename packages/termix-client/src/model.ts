import { z } from 'zod';

/**
 * An SSH host, merged with its status entry. Termix publishes no schema for hosts or status, so
 * `name`, `ip` and the status fields are read defensively and are null when absent.
 */
export interface TermixHost {
  id: string;
  name: string | null;
  ip: string | null;
  /** Null when the status map had nothing readable for this host. */
  online: boolean | null;
  /** When the host was last seen or checked. Null while online. */
  lastSeenAt: string | null;
}

/** An active terminal session: the caller's own, or one shared with the caller. */
export interface TermixSession {
  sessionId: string;
  hostId: string;
  hostName: string | null;
  isConnected: boolean;
  /** Epoch milliseconds. */
  createdAt: number | null;
  isOwnSession: boolean;
  /** Null for the caller's own session. */
  sharedByUsername: string | null;
  /** Null for the caller's own session. */
  permissionLevel: string | null;
}

const hostSchema = z.object({
  id: z.union([z.string().min(1), z.number()]),
  name: z.string().nullable().optional(),
  ip: z.string().nullable().optional()
});

const sessionSchema = z.object({
  sessionId: z.string().min(1),
  hostId: z.union([z.string(), z.number()]),
  hostName: z.string().nullable().optional(),
  isConnected: z.boolean().nullable().optional(),
  createdAt: z.number().nullable().optional(),
  isOwnSession: z.boolean().nullable().optional(),
  sharedByUsername: z.string().nullable().optional(),
  permissionLevel: z.string().nullable().optional()
});

const ONLINE_WORDS = new Set(['online', 'up', 'connected']);
const OFFLINE_WORDS = new Set(['offline', 'down', 'disconnected', 'unreachable']);

/** One status-map entry: a bare boolean, or an object with a connectivity flag or word. */
export function readStatusEntry(entry: unknown): { online: boolean | null; lastSeenAt: string | null } {
  if (typeof entry === 'boolean') return { online: entry, lastSeenAt: null };
  if (typeof entry !== 'object' || entry === null) return { online: null, lastSeenAt: null };
  const record = entry as Record<string, unknown>;
  let online: boolean | null = null;
  for (const key of ['connected', 'isConnected', 'online', 'isOnline']) {
    if (typeof record[key] === 'boolean') {
      online = record[key] as boolean;
      break;
    }
  }
  const word = typeof record['status'] === 'string' ? record['status'].toLowerCase() : null;
  if (online === null && word !== null) online = ONLINE_WORDS.has(word) ? true : OFFLINE_WORDS.has(word) ? false : null;
  const lastSeen = ['lastSeen', 'lastChecked', 'updatedAt', 'timestamp']
    .map((key) => record[key])
    .find((value): value is string => typeof value === 'string' && value !== '');
  return { online, lastSeenAt: lastSeen ?? null };
}

export function parseHost(raw: unknown, status: Record<string, unknown>): TermixHost | null {
  const parsed = hostSchema.safeParse(raw);
  if (!parsed.success) return null;
  const id = String(parsed.data.id);
  const { online, lastSeenAt } = readStatusEntry(Object.hasOwn(status, id) ? status[id] : undefined);
  return {
    id,
    name: parsed.data.name ?? null,
    ip: parsed.data.ip ?? null,
    online,
    lastSeenAt: online === true ? null : lastSeenAt
  };
}

export function parseSession(raw: unknown): TermixSession | null {
  const parsed = sessionSchema.safeParse(raw);
  if (!parsed.success) return null;
  const value = parsed.data;
  return {
    sessionId: value.sessionId,
    hostId: String(value.hostId),
    hostName: value.hostName ?? null,
    isConnected: value.isConnected ?? false,
    createdAt: value.createdAt ?? null,
    isOwnSession: value.isOwnSession ?? true,
    sharedByUsername: value.sharedByUsername ?? null,
    permissionLevel: value.permissionLevel ?? null
  };
}

/** Accepts a bare array, or one wrapped under one of `keys`. */
export function listRows(body: unknown, keys: readonly string[]): unknown[] | null {
  if (Array.isArray(body)) return body as unknown[];
  if (typeof body !== 'object' || body === null) return null;
  for (const key of keys) {
    const wrapped = (body as Record<string, unknown>)[key];
    if (Array.isArray(wrapped)) return wrapped as unknown[];
  }
  return null;
}
