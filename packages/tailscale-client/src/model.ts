import { z } from 'zod';

/** One device in a tailnet. Key material and connectivity diagnostics are never included. */
export interface TailscaleDevice {
  /** `nodeId`, Tailscale's preferred identifier, or the legacy numeric `id` when absent. */
  id: string;
  /** The legacy numeric id, as a string, when present. */
  legacyId: string | null;
  /** The MagicDNS name, e.g. `web-01.example-tailnet.ts.net`. */
  name: string | null;
  hostname: string | null;
  /** Tailscale IPv4 and IPv6 addresses. */
  addresses: string[];
  /** Whether the control plane reports the node as connected now. */
  online: boolean;
  /** When the node was last connected. Null while it is connected. */
  lastSeen: string | null;
  os: string | null;
  /** The owning user's login name. */
  user: string | null;
  authorized: boolean | null;
  tags: string[];
  clientVersion: string | null;
  updateAvailable: boolean | null;
  created: string | null;
  /** When the node key expires. */
  expires: string | null;
  keyExpiryDisabled: boolean | null;
}

const text = z.string().nullable().optional();
const flag = z.boolean().nullable().optional();

const deviceSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  nodeId: z.string().optional(),
  name: text,
  hostname: text,
  addresses: z.array(z.string()).nullable().optional(),
  lastSeen: text,
  connectedToControl: flag,
  os: text,
  user: text,
  authorized: flag,
  tags: z.array(z.string()).nullable().optional(),
  clientVersion: text,
  updateAvailable: flag,
  created: text,
  expires: text,
  keyExpiryDisabled: flag
});

const nonEmpty = (value: string | null | undefined): string | null =>
  value === undefined || value === null || value === '' ? null : value;

/** Reads one `Device` record, or null when it has no identifier or a field has the wrong type. */
export function parseDevice(raw: unknown): TailscaleDevice | null {
  const parsed = deviceSchema.safeParse(raw);
  if (!parsed.success) return null;
  const value = parsed.data;
  const legacyId = value.id === undefined || value.id === '' ? null : String(value.id);
  const id = nonEmpty(value.nodeId) ?? legacyId;
  if (id === null) return null;
  const online = value.connectedToControl ?? false;
  return {
    id,
    legacyId,
    name: nonEmpty(value.name),
    hostname: nonEmpty(value.hostname),
    addresses: value.addresses ?? [],
    online,
    // Tailscale documents lastSeen as absent while connected; keep that true even if a server disagrees.
    lastSeen: online ? null : nonEmpty(value.lastSeen),
    os: nonEmpty(value.os),
    user: nonEmpty(value.user),
    authorized: value.authorized ?? null,
    tags: value.tags ?? [],
    clientVersion: nonEmpty(value.clientVersion),
    updateAvailable: value.updateAvailable ?? null,
    created: nonEmpty(value.created),
    expires: nonEmpty(value.expires),
    keyExpiryDisabled: value.keyExpiryDisabled ?? null
  };
}

/** Accepts the documented `{devices: [...]}` wrapper and a bare array. */
export function deviceRows(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body as unknown[];
  const wrapped = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['devices'] : undefined;
  return Array.isArray(wrapped) ? (wrapped as unknown[]) : null;
}
