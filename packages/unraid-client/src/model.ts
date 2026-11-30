import { z } from 'zod';

export interface UnraidHost {
  id: string;
  hostname: string | null;
  /** The server's clock when it answered. */
  time: string | null;
  /** Boot time, as Unraid reports it. */
  uptime: string | null;
  unraidVersion: string | null;
  apiVersion: string | null;
  kernelVersion: string | null;
  manufacturer: string | null;
  model: string | null;
  virtual: boolean | null;
}

/** Decimal strings: Unraid's BigInt values can exceed 2^53. */
export interface UnraidCapacity {
  free: string | null;
  used: string | null;
  total: string | null;
}

export interface UnraidParityCheck {
  /** e.g. `NEVER_RUN`, `RUNNING`, `PAUSED`, `COMPLETED`, `CANCELLED`, `FAILED`. */
  status: string;
  errors: number | null;
  progress: number | null;
  running: boolean | null;
  paused: boolean | null;
  correcting: boolean | null;
  date: string | null;
  duration: number | null;
  speed: string | null;
}

export interface UnraidDisk {
  id: string;
  index: number;
  name: string | null;
  device: string | null;
  /** `PARITY`, `DATA`, `CACHE` or `FLASH`. */
  type: string;
  /** e.g. `DISK_OK`, `DISK_NP` (empty slot), `DISK_DSBL`. */
  status: string | null;
  sizeKb: string | null;
  filesystemSizeKb: string | null;
  filesystemFreeKb: string | null;
  filesystemUsedKb: string | null;
  filesystemType: string | null;
  temperatureC: number | null;
  errors: string | null;
  rotational: boolean | null;
  spinning: boolean | null;
}

export interface UnraidArray {
  id: string;
  /** e.g. `STARTED`, `STOPPED`. */
  state: string;
  capacityKilobytes: UnraidCapacity;
  capacityDisks: UnraidCapacity;
  parity: UnraidParityCheck;
  /** Parity disks, then data disks, then cache disks. */
  disks: UnraidDisk[];
}

export interface UnraidContainerPort {
  ip: string | null;
  privatePort: number | null;
  publicPort: number | null;
  /** `TCP` or `UDP`. */
  protocol: string;
}

export interface UnraidContainer {
  id: string;
  names: string[];
  image: string;
  /** Unix seconds. */
  created: number;
  /** `RUNNING`, `PAUSED` or `EXITED`. */
  state: string;
  /** Docker's text, e.g. `Up 3 days`. */
  status: string;
  autoStart: boolean;
  updateAvailable: boolean | null;
  rebuildReady: boolean | null;
  ports: UnraidContainerPort[];
}

const text = z.string().nullable().optional();
const bigint = z.union([z.string(), z.number()]).nullable().optional();
const bool = z.boolean().nullable().optional();

export const hostSchema = z.object({
  info: z.object({
    id: z.string().min(1),
    time: text,
    os: z.object({ hostname: text, release: text, uptime: text }).nullable().optional(),
    system: z.object({ manufacturer: text, model: text, virtual: bool }).nullable().optional(),
    versions: z
      .object({ core: z.object({ unraid: text, api: text, kernel: text }).nullable().optional() })
      .nullable()
      .optional()
  })
});

const capacitySchema = z.object({ free: bigint, used: bigint, total: bigint });

const diskSchema = z.object({
  id: z.string().min(1),
  idx: z.number().int(),
  name: text,
  device: text,
  type: z.string(),
  status: text,
  size: bigint,
  temp: z.number().nullable().optional(),
  numErrors: bigint,
  fsSize: bigint,
  fsFree: bigint,
  fsUsed: bigint,
  fsType: text,
  rotational: bool,
  isSpinning: bool
});

export const arraySchema = z.object({
  array: z.object({
    id: z.string().min(1),
    state: z.string(),
    capacity: z.object({ kilobytes: capacitySchema, disks: capacitySchema }),
    parityCheckStatus: z.object({
      status: z.string(),
      errors: z.number().int().nullable().optional(),
      progress: z.number().nullable().optional(),
      running: bool,
      paused: bool,
      correcting: bool,
      date: text,
      duration: z.number().int().nullable().optional(),
      speed: text
    }),
    parities: z.array(diskSchema),
    disks: z.array(diskSchema),
    caches: z.array(diskSchema)
  })
});

export const containersSchema = z.object({
  docker: z.object({
    id: z.string().min(1),
    containers: z.array(
      z.object({
        id: z.string().min(1),
        names: z.array(z.string()),
        image: z.string(),
        created: z.number().int(),
        state: z.string(),
        status: z.string(),
        autoStart: z.boolean(),
        isUpdateAvailable: bool,
        isRebuildReady: bool,
        ports: z.array(
          z.object({
            ip: text,
            privatePort: z.number().int().nullable().optional(),
            publicPort: z.number().int().nullable().optional(),
            type: z.string()
          })
        )
      })
    )
  })
});

const decimal = (value: string | number | null | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

export function toHost(data: z.infer<typeof hostSchema>): UnraidHost {
  const { info } = data;
  return {
    id: info.id,
    hostname: info.os?.hostname ?? null,
    time: info.time ?? null,
    uptime: info.os?.uptime ?? null,
    unraidVersion: info.versions?.core?.unraid ?? info.os?.release ?? null,
    apiVersion: info.versions?.core?.api ?? null,
    kernelVersion: info.versions?.core?.kernel ?? null,
    manufacturer: info.system?.manufacturer ?? null,
    model: info.system?.model ?? null,
    virtual: info.system?.virtual ?? null
  };
}

const toCapacity = (value: z.infer<typeof capacitySchema>): UnraidCapacity => ({
  free: decimal(value.free),
  used: decimal(value.used),
  total: decimal(value.total)
});

const toDisk = (disk: z.infer<typeof diskSchema>): UnraidDisk => ({
  id: disk.id,
  index: disk.idx,
  name: disk.name ?? null,
  device: disk.device ?? null,
  type: disk.type,
  status: disk.status ?? null,
  sizeKb: decimal(disk.size),
  filesystemSizeKb: decimal(disk.fsSize),
  filesystemFreeKb: decimal(disk.fsFree),
  filesystemUsedKb: decimal(disk.fsUsed),
  filesystemType: disk.fsType ?? null,
  temperatureC: disk.temp ?? null,
  errors: decimal(disk.numErrors),
  rotational: disk.rotational ?? null,
  spinning: disk.isSpinning ?? null
});

export function toArray(data: z.infer<typeof arraySchema>): UnraidArray {
  const { array } = data;
  const parity = array.parityCheckStatus;
  return {
    id: array.id,
    state: array.state,
    capacityKilobytes: toCapacity(array.capacity.kilobytes),
    capacityDisks: toCapacity(array.capacity.disks),
    parity: {
      status: parity.status,
      errors: parity.errors ?? null,
      progress: parity.progress ?? null,
      running: parity.running ?? null,
      paused: parity.paused ?? null,
      correcting: parity.correcting ?? null,
      date: parity.date ?? null,
      duration: parity.duration ?? null,
      speed: parity.speed ?? null
    },
    disks: [...array.parities, ...array.disks, ...array.caches].map(toDisk)
  };
}

export function toContainers(data: z.infer<typeof containersSchema>): UnraidContainer[] {
  return data.docker.containers.map((container) => ({
    id: container.id,
    names: container.names,
    image: container.image,
    created: container.created,
    state: container.state,
    status: container.status,
    autoStart: container.autoStart,
    updateAvailable: container.isUpdateAvailable ?? null,
    rebuildReady: container.isRebuildReady ?? null,
    ports: container.ports.map((port) => ({
      ip: port.ip ?? null,
      privatePort: port.privatePort ?? null,
      publicPort: port.publicPort ?? null,
      protocol: port.type
    }))
  }));
}

export type UnraidArrayHealth = 'ok' | 'degraded' | 'failing';

/**
 * A conservative summary. `failing`: a disk that is not `DISK_OK` (an empty slot, `DISK_NP`,
 * is fine), a disk with read or write errors, or a failed parity check. `degraded`: the array
 * is not started, a parity check is running or paused, or the read came with GraphQL issues.
 */
export function unraidArrayHealth(array: UnraidArray, issues: readonly unknown[] = []): UnraidArrayHealth {
  const diskFailing = array.disks.some((disk) => {
    const errors = disk.errors !== null && /^\d+$/.test(disk.errors) ? BigInt(disk.errors) : 0n;
    return (disk.status !== null && disk.status !== 'DISK_OK' && disk.status !== 'DISK_NP') || errors > 0n;
  });
  if (diskFailing || array.parity.status === 'FAILED') return 'failing';
  if (issues.length > 0 || array.state !== 'STARTED' || array.parity.status === 'RUNNING' || array.parity.status === 'PAUSED') {
    return 'degraded';
  }
  return 'ok';
}
