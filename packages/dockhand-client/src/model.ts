import { z } from 'zod';

/** The connection types Dockhand documents for an environment. */
export const DOCKHAND_CONNECTION_TYPES = ['socket', 'direct', 'hawser-standard', 'hawser-edge'] as const;
export type DockhandConnectionType = (typeof DOCKHAND_CONNECTION_TYPES)[number];
/** Dockhand allows at most this many labels on an environment. */
export const DOCKHAND_MAX_LABELS = 10;

/**
 * A Docker host Dockhand manages, which Dockhand calls an environment. TLS material and the
 * Hawser agent token are never read: only whether they are set.
 */
export interface DockhandEnvironment {
  id: string;
  name: string;
  /** Dockhand's default, `socket`, when absent. */
  connectionType: string;
  host: string | null;
  port: number | null;
  protocol: string | null;
  socketPath: string | null;
  /** Whether a CA, certificate or key is stored. */
  tlsConfigured: boolean;
  tlsSkipVerify: boolean | null;
  labels: string[];
  publicIp: string | null;
  /** Whether a Hawser agent token is stored. */
  hawserConfigured: boolean;
  hawserLastSeen: string | null;
  updatedAt: string | null;
}

export interface DockhandPort {
  /** Null for all addresses. */
  bindAddress: string | null;
  privatePort: number;
  /** Null for a port that is exposed but not published. */
  publicPort: number | null;
  protocol: string;
}

/** A container. Of its labels, only the Compose project and service are read. */
export interface DockhandContainer {
  id: string;
  environmentId: string;
  name: string | null;
  image: string | null;
  /** Docker's state, verbatim: `running`, `exited`, … Empty when absent. */
  state: string;
  /** Docker's status line, e.g. `Up 3 days`. */
  status: string | null;
  ports: DockhandPort[];
  restartCount: number | null;
  composeProject: string | null;
  composeService: string | null;
  /** Names of attached networks; `host` for host networking. */
  networks: string[];
  /** `healthy`, `unhealthy` or `starting` when the image defines a check. */
  health: string | null;
  /** Unix seconds. */
  createdAt: number | null;
}

/** A Compose stack. `status` is kept verbatim (documented: running, stopped, partial, created). */
export interface DockhandStack {
  name: string;
  environmentId: string;
  status: string;
  /** `internal`, `git` or `external`. */
  sourceType: string | null;
  containerCount: number;
  runningContainerCount: number;
}

/** A container that Dockhand's own scheduled check found an image update for. */
export interface DockhandPendingUpdate {
  containerId: string;
  environmentId: string;
  containerName: string;
  currentImage: string;
  hasImageUpdate: boolean;
  pinnedToDigest: boolean;
  checkedAt: string | null;
  /** A newer tag, when Dockhand found one. */
  newerVersion: string | null;
  /** `major`, `minor` or `patch`, verbatim. */
  newerVersionBump: string | null;
}

/** An environment to create. TLS material and the Hawser token are write-only. */
export interface DockhandEnvironmentInput {
  name: string;
  connectionType: DockhandConnectionType;
  host?: string | null;
  port?: number | null;
  protocol?: string | null;
  socketPath?: string | null;
  tlsSkipVerify?: boolean | null;
  labels?: string[];
  publicIp?: string | null;
  tlsCa?: string;
  tlsCert?: string;
  tlsKey?: string;
  hawserToken?: string;
}

const text = z.string().nullable().optional();

const environmentSchema = z.object({
  id: z.union([z.string().min(1), z.number()]),
  name: z.string(),
  connectionType: z.string().optional(),
  host: text,
  port: z.union([z.string(), z.number()]).nullable().optional(),
  protocol: text,
  socketPath: text,
  tlsSkipVerify: z.boolean().nullable().optional(),
  labels: z.array(z.string()).nullable().optional(),
  publicIp: text,
  hawserLastSeen: text,
  updatedAt: text
});

function present(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  return typeof value === 'string' ? value.length > 0 : value !== null && value !== undefined;
}

function toPort(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : /^\d{1,5}$/.test(value.trim()) ? Number(value) : Number.NaN;
  return Number.isInteger(parsed) ? parsed : null;
}

export function parseEnvironment(raw: unknown): DockhandEnvironment | null {
  const parsed = environmentSchema.safeParse(raw);
  if (!parsed.success) return null;
  const value = parsed.data;
  // Presence is read from the raw record: the schema has already dropped the secret fields.
  const record = raw as Record<string, unknown>;
  return {
    id: String(value.id),
    name: value.name,
    connectionType: value.connectionType ?? 'socket',
    host: value.host ?? null,
    port: toPort(value.port),
    protocol: value.protocol ?? null,
    socketPath: value.socketPath ?? null,
    tlsConfigured: present(record, 'tlsCa') || present(record, 'tlsCert') || present(record, 'tlsKey'),
    tlsSkipVerify: value.tlsSkipVerify ?? null,
    labels: value.labels ?? [],
    publicIp: value.publicIp ?? null,
    hawserConfigured: present(record, 'hawserToken'),
    hawserLastSeen: value.hawserLastSeen ?? null,
    updatedAt: value.updatedAt ?? null
  };
}

const portSchema = z.object({
  IP: text,
  PrivatePort: z.number(),
  PublicPort: z.number().nullable().optional(),
  Type: text
});

const containerSchema = z.object({
  id: z.string().min(1),
  name: text,
  image: text,
  state: text,
  status: text,
  ports: z.array(z.unknown()).nullable().optional(),
  restartCount: z.number().nullable().optional(),
  labels: z.record(z.string(), z.unknown()).nullable().optional(),
  networks: z.record(z.string(), z.unknown()).nullable().optional(),
  health: text,
  created: z.number().nullable().optional()
});

function label(labels: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = labels?.[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

export function parseContainer(raw: unknown, environmentId: string): DockhandContainer | null {
  const parsed = containerSchema.safeParse(raw);
  if (!parsed.success) return null;
  const value = parsed.data;
  const ports = (value.ports ?? []).flatMap((entry): DockhandPort[] => {
    const port = portSchema.safeParse(entry);
    if (!port.success) return [];
    return [
      {
        bindAddress: port.data.IP === '' ? null : (port.data.IP ?? null),
        privatePort: port.data.PrivatePort,
        publicPort: port.data.PublicPort ?? null,
        protocol: port.data.Type ?? 'tcp'
      }
    ];
  });
  return {
    id: value.id,
    environmentId,
    name: value.name ?? null,
    image: value.image ?? null,
    state: value.state ?? '',
    status: value.status ?? null,
    ports,
    restartCount: value.restartCount ?? null,
    composeProject: label(value.labels, 'com.docker.compose.project'),
    composeService: label(value.labels, 'com.docker.compose.service'),
    networks: Object.keys(value.networks ?? {}),
    health: value.health ?? null,
    createdAt: value.created ?? null
  };
}

const stackSchema = z.object({
  name: z.string().min(1),
  status: text,
  sourceType: text,
  containers: z.array(z.unknown()).nullable().optional(),
  containerDetails: z.array(z.unknown()).nullable().optional()
});

export function parseStack(raw: unknown, environmentId: string): DockhandStack | null {
  const parsed = stackSchema.safeParse(raw);
  if (!parsed.success) return null;
  const details = parsed.data.containerDetails ?? [];
  const running = details.filter(
    (detail) => typeof detail === 'object' && detail !== null && (detail as Record<string, unknown>)['state'] === 'running'
  ).length;
  return {
    name: parsed.data.name,
    environmentId,
    status: parsed.data.status ?? '',
    sourceType: parsed.data.sourceType ?? null,
    containerCount: parsed.data.containers?.length ?? details.length,
    runningContainerCount: running
  };
}

const pendingUpdateSchema = z.object({
  containerId: z.string().min(1),
  containerName: z.string(),
  currentImage: z.string(),
  checkedAt: text,
  hasImageUpdate: z.boolean(),
  pinnedToDigest: z.boolean().nullable().optional(),
  newerVersion: z.unknown().optional()
});

function newerVersion(value: unknown): { version: string | null; bump: string | null } {
  if (typeof value === 'string') return { version: value === '' ? null : value, bump: null };
  if (typeof value !== 'object' || value === null) return { version: null, bump: null };
  const record = value as Record<string, unknown>;
  const version = ['tag', 'version', 'name'].map((key) => record[key]).find((v) => typeof v === 'string' && v !== '');
  const bump = record['bump'];
  return {
    version: typeof version === 'string' ? version : null,
    bump: typeof bump === 'string' && bump !== '' ? bump : null
  };
}

export function parsePendingUpdate(raw: unknown, environmentId: string): DockhandPendingUpdate | null {
  const parsed = pendingUpdateSchema.safeParse(raw);
  if (!parsed.success) return null;
  const value = parsed.data;
  const newer = newerVersion(value.newerVersion);
  return {
    containerId: value.containerId,
    environmentId,
    containerName: value.containerName,
    currentImage: value.currentImage,
    hasImageUpdate: value.hasImageUpdate,
    pinnedToDigest: value.pinnedToDigest ?? false,
    checkedAt: value.checkedAt ?? null,
    newerVersion: newer.version,
    newerVersionBump: newer.bump
  };
}

/** Accepts a bare array and an object wrapping one under `key`: Dockhand documents both. */
export function listRows(body: unknown, key: string): unknown[] | null {
  if (Array.isArray(body)) return body as unknown[];
  const wrapped = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[key] : undefined;
  return Array.isArray(wrapped) ? (wrapped as unknown[]) : null;
}
