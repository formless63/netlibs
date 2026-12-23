/** What callers pass in: checked before anything is sent, then mapped to OpenPost's field names. */
import { z } from 'zod';

export interface OpenPostMediaRef {
  mediaId: string;
  altText?: string;
  /** `attachment`, `cover` or `thumbnail`. */
  role?: string;
  thumbnailTimestampMs?: number;
  settings?: Record<string, unknown>;
}

/** A destination's own version of the post. */
export interface OpenPostRenditionInput {
  socialAccountId: string;
  title?: string;
  body?: string;
  description?: string;
  /** Content profile override. */
  profile?: string;
  outputProfile?: string;
  targetKey?: string;
  formatLocked?: boolean;
  /** Provider-specific settings, as OpenPost names them. */
  settings?: Record<string, unknown>;
  media?: readonly OpenPostMediaRef[];
  scheduleOverride?: Date | string;
}

export interface OpenPostPublicationInput {
  workspaceId: string;
  title: string;
  /** E.g. `short_text`, `image_post` or `short_video`. */
  contentProfile: string;
  sourceText: string;
  sourceUrl?: string;
  /** Accounts to create default renditions for. Without any, the draft has no destination. */
  socialAccountIds?: readonly string[];
  socialSetId?: string;
  media?: readonly OpenPostMediaRef[];
  renditions?: readonly OpenPostRenditionInput[];
  /** A `Date` or an RFC 3339 string. Set it before calling `schedulePublication`. */
  scheduledAt?: Date | string;
  /** 0 to 60. */
  randomDelayMinutes?: number;
  creationPreset?: 'post' | 'thread' | 'story' | 'short_video' | 'video';
  audience?: string;
  goal?: string;
  metadata?: Record<string, unknown>;
}

export interface OpenPostUploadInput {
  workspaceId: string;
  filename: string;
  /** Exact size in bytes. */
  size: number;
  mimeType?: string;
  altText?: string;
  /** SHA-256 of the file in hex, so that OpenPost can reuse an identical asset. */
  sha256?: string;
  retentionClass?: 'library' | 'temporary';
}

// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export const line = z.string().refine((value) => value.trim() !== '' && !CONTROL.test(value));
/** An id that stays one path segment: `.` and `..` would change the path. */
export const id = line.refine((value) => value !== '.' && value !== '..');

const json = z.record(z.string(), z.json());
const time = z
  .union([z.date(), z.iso.datetime({ offset: true })])
  .transform((value) => (typeof value === 'string' ? value : value.toISOString()));

const mediaRef = z
  .strictObject({
    mediaId: id,
    altText: z.string().optional(),
    role: line.optional(),
    thumbnailTimestampMs: z.int().min(0).optional(),
    settings: json.optional()
  })
  .transform((m) => ({
    media_id: m.mediaId,
    alt_text: m.altText,
    role: m.role,
    thumbnail_timestamp_ms: m.thumbnailTimestampMs,
    settings: m.settings
  }));

const rendition = z
  .strictObject({
    socialAccountId: id,
    title: z.string().optional(),
    body: z.string().optional(),
    description: z.string().optional(),
    profile: line.optional(),
    outputProfile: line.optional(),
    targetKey: line.optional(),
    formatLocked: z.boolean().optional(),
    settings: json.optional(),
    media: z.array(mediaRef).optional(),
    scheduleOverride: time.optional()
  })
  .transform((r) => ({
    social_account_id: r.socialAccountId,
    title: r.title,
    body: r.body,
    description: r.description,
    profile: r.profile,
    output_profile: r.outputProfile,
    target_key: r.targetKey,
    format_locked: r.formatLocked,
    settings: r.settings,
    media: r.media,
    schedule_override: r.scheduleOverride
  }));

export const publicationInputSchema = z
  .strictObject({
    workspaceId: id,
    title: z.string(),
    contentProfile: line,
    sourceText: z.string(),
    sourceUrl: line.optional(),
    socialAccountIds: z.array(id).optional(),
    socialSetId: id.optional(),
    media: z.array(mediaRef).optional(),
    renditions: z.array(rendition).optional(),
    scheduledAt: time.optional(),
    randomDelayMinutes: z.int().min(0).max(60).optional(),
    creationPreset: z.enum(['post', 'thread', 'story', 'short_video', 'video']).optional(),
    audience: z.string().optional(),
    goal: z.string().optional(),
    metadata: json.optional()
  })
  // Absent fields stay `undefined`, which JSON leaves out.
  .transform((p) => ({
    workspace_id: p.workspaceId,
    title: p.title,
    content_profile: p.contentProfile,
    source_text: p.sourceText,
    source_url: p.sourceUrl,
    social_account_ids: p.socialAccountIds,
    social_set_id: p.socialSetId,
    media: p.media,
    renditions: p.renditions,
    scheduled_at: p.scheduledAt,
    random_delay_minutes: p.randomDelayMinutes,
    creation_preset: p.creationPreset,
    audience: p.audience,
    goal: p.goal,
    metadata: p.metadata
  }));

export const uploadInputSchema = z
  .strictObject({
    workspaceId: id,
    filename: line,
    size: z.int().positive(),
    mimeType: line.optional(),
    altText: z.string().optional(),
    sha256: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/)
      .optional(),
    retentionClass: z.enum(['library', 'temporary']).optional()
  })
  .transform((u) => ({
    workspace_id: u.workspaceId,
    filename: u.filename,
    size: u.size,
    mime_type: u.mimeType,
    alt_text: u.altText,
    client_sha256: u.sha256,
    retention_class: u.retentionClass
  }));
