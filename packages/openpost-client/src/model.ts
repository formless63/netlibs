/** OpenPost's answers, checked and mapped to the package's own shapes. `null` means "not stated". */
import { z } from 'zod';

export interface OpenPostAccount {
  /** OpenPost's account id: what a publication takes in `socialAccountIds`. */
  id: string;
  slug: string | null;
  platform: string;
  /** The account id on the platform. */
  externalAccountId: string | null;
  username: string | null;
  /** Internal label set in OpenPost. */
  alias: string | null;
  kind: string | null;
  avatarUrl: string | null;
  instanceUrl: string | null;
  active: boolean;
  messagingOnly: boolean | null;
  threadRepliesSupported: boolean | null;
  limitProfile: string | null;
  publishingBackend: string | null;
}

export interface OpenPostMedia {
  /** Use this id in publications; it can differ from the upload session's. */
  id: string;
  mimeType: string | null;
  size: number | null;
  filename: string | null;
  url: string | null;
  altText: string | null;
  processingStatus: string | null;
  analysisStatus: string | null;
  deduped: boolean | null;
}

export interface OpenPostAttachedMedia {
  id: string;
  mimeType: string | null;
  role: string | null;
  altText: string | null;
  url: string | null;
}

/** Why a destination failed. The message is the server's text and may quote the post. */
export interface OpenPostRenditionError {
  code: string | null;
  kind: string | null;
  message: string | null;
  httpStatus: number | null;
  retryable: boolean;
  retryAt: string | null;
  action: string | null;
}

/** A publication's version for one destination account. */
export interface OpenPostRendition {
  id: string;
  socialAccountId: string;
  targetKey: string | null;
  platform: string;
  status: string;
  title: string | null;
  body: string | null;
  description: string | null;
  profile: string | null;
  outputProfile: string | null;
  externalId: string | null;
  externalUrl: string | null;
  scheduleOverride: string | null;
  error: OpenPostRenditionError | null;
  media: OpenPostAttachedMedia[];
}

export interface OpenPostPublication {
  id: string;
  workspaceId: string;
  /** Pass to `schedulePublication` or `publishPublicationNow` as `expectedRevision`. */
  revision: number;
  status: string;
  title: string | null;
  sourceText: string | null;
  sourceUrl: string | null;
  contentProfile: string | null;
  socialSetId: string | null;
  reviewState: string | null;
  scheduledAt: string | null;
  actualRunAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  renditions: OpenPostRendition[];
  media: OpenPostAttachedMedia[];
}

export interface OpenPostValidationIssue {
  severity: string;
  code: string;
  /** The server's text, which may quote the post. */
  message: string;
  field: string | null;
  provider: string | null;
  profile: string | null;
  outputProfile: string | null;
  scope: string | null;
  scopeId: string | null;
  segmentId: string | null;
  mediaId: string | null;
}

export interface OpenPostValidation {
  valid: boolean;
  issues: OpenPostValidationIssue[];
}

export interface OpenPostDelivery {
  state: string;
  externalId: string | null;
  externalUrl: string | null;
  errorCode: string | null;
  errorKind: string | null;
  recoveryAction: string | null;
}

export interface OpenPostCommandRendition {
  id: string;
  socialAccountId: string;
  targetKey: string | null;
  platform: string;
  status: string;
  delivery: OpenPostDelivery | null;
}

/**
 * What the server said after accepting a schedule or publish command. Accepting is not
 * publishing: read the publication later for each destination's result.
 */
export interface OpenPostCommandResult {
  message: string;
  publicationId: string | null;
  jobId: string | null;
  revision: number | null;
  renditions: OpenPostCommandRendition[];
}

/** OpenPost sends `""` or omits a field it has nothing for. */
const text = z
  .string()
  .nullish()
  .transform((value) => value || null);
const number = z
  .number()
  .nullish()
  .transform((value) => value ?? null);
const flag = z
  .boolean()
  .nullish()
  .transform((value) => value ?? null);
const list = <T extends z.ZodType>(item: T) =>
  z
    .array(item)
    .nullish()
    .transform((value): z.output<T>[] => value ?? []);
const required = z.string().min(1);

export const healthSchema = z.object({ status: z.string() });

export const accountsSchema = z
  .array(
    z
      .object({
        id: required,
        slug: text,
        platform: required,
        account_id: text,
        account_username: text,
        alias: text,
        account_kind: text,
        account_avatar_url: text,
        instance_url: text,
        is_active: z.boolean(),
        messaging_only: flag,
        thread_replies_supported: flag,
        limit_profile: text,
        publishing_backend: text
      })
      .transform(
        (a): OpenPostAccount => ({
          id: a.id,
          slug: a.slug,
          platform: a.platform,
          externalAccountId: a.account_id,
          username: a.account_username,
          alias: a.alias,
          kind: a.account_kind,
          avatarUrl: a.account_avatar_url,
          instanceUrl: a.instance_url,
          active: a.is_active,
          messagingOnly: a.messaging_only,
          threadRepliesSupported: a.thread_replies_supported,
          limitProfile: a.limit_profile,
          publishingBackend: a.publishing_backend
        })
      )
  )
  // The API describes the list as nullable: null is an empty workspace.
  .nullable()
  .transform((value) => value ?? []);

/** A deduplicated session comes with a blank `upload`, so it is not read. */
export const uploadSessionSchema = z.discriminatedUnion('deduped', [
  z.object({ media_id: required, deduped: z.literal(true) }),
  z.object({
    media_id: required,
    deduped: z.literal(false),
    upload: z.object({
      mode: z.literal('single'),
      method: z.literal('PUT'),
      url: required,
      headers: z
        .record(z.string(), z.string())
        .nullish()
        .transform((value) => value ?? {}),
      expires_at: text
    })
  })
]);

export const mediaSchema = z
  .object({
    id: required,
    mime_type: text,
    size: number,
    original_filename: text,
    url: text,
    alt_text: text,
    processing_status: text,
    analysis_status: text,
    deduped: flag
  })
  .transform(
    (m): OpenPostMedia => ({
      id: m.id,
      mimeType: m.mime_type,
      size: m.size,
      filename: m.original_filename,
      url: m.url,
      altText: m.alt_text,
      processingStatus: m.processing_status,
      analysisStatus: m.analysis_status,
      deduped: m.deduped
    })
  );

const attachedMedia = z
  .object({ id: required, mime_type: text, role: text, alt_text: text, url: text })
  .transform((m): OpenPostAttachedMedia => ({ id: m.id, mimeType: m.mime_type, role: m.role, altText: m.alt_text, url: m.url }));

const rendition = z
  .object({
    id: required,
    social_account_id: required,
    target_key: text,
    platform: required,
    status: required,
    title: text,
    body: text,
    description: text,
    profile: text,
    output_profile: text,
    external_id: text,
    external_url: text,
    schedule_override: text,
    error_code: text,
    error_kind: text,
    error_message: text,
    error_http_status: number,
    error_retryable: flag,
    error_retry_at: text,
    error_action: text,
    media: list(attachedMedia)
  })
  .transform(
    (r): OpenPostRendition => ({
      id: r.id,
      socialAccountId: r.social_account_id,
      targetKey: r.target_key,
      platform: r.platform,
      status: r.status,
      title: r.title,
      body: r.body,
      description: r.description,
      profile: r.profile,
      outputProfile: r.output_profile,
      externalId: r.external_id,
      externalUrl: r.external_url,
      scheduleOverride: r.schedule_override,
      error:
        r.error_code || r.error_kind || r.error_message
          ? {
              code: r.error_code,
              kind: r.error_kind,
              message: r.error_message,
              httpStatus: r.error_http_status || null,
              retryable: r.error_retryable ?? false,
              retryAt: r.error_retry_at,
              action: r.error_action
            }
          : null,
      media: r.media
    })
  );

export const publicationSchema = z
  .object({
    id: required,
    workspace_id: required,
    revision: z.int(),
    status: required,
    title: text,
    source_text: text,
    source_url: text,
    content_profile: text,
    social_set_id: text,
    review_state: text,
    scheduled_at: text,
    actual_run_at: text,
    created_at: text,
    updated_at: text,
    renditions: list(rendition),
    media: list(attachedMedia)
  })
  .transform(
    (p): OpenPostPublication => ({
      id: p.id,
      workspaceId: p.workspace_id,
      revision: p.revision,
      status: p.status,
      title: p.title,
      sourceText: p.source_text,
      sourceUrl: p.source_url,
      contentProfile: p.content_profile,
      socialSetId: p.social_set_id,
      reviewState: p.review_state,
      scheduledAt: p.scheduled_at,
      actualRunAt: p.actual_run_at,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
      renditions: p.renditions,
      media: p.media
    })
  );

const issue = z
  .object({
    severity: z.string(),
    code: z.string(),
    message: text,
    fallback_message: text,
    field: text,
    provider: text,
    profile: text,
    output_profile: text,
    scope: text,
    scope_id: text,
    segment_id: text,
    media_id: text
  })
  .transform(
    (i): OpenPostValidationIssue => ({
      severity: i.severity,
      code: i.code,
      message: i.message ?? i.fallback_message ?? '',
      field: i.field,
      provider: i.provider,
      profile: i.profile,
      outputProfile: i.output_profile,
      scope: i.scope,
      scopeId: i.scope_id,
      segmentId: i.segment_id,
      mediaId: i.media_id
    })
  );

export const validationSchema = z.object({ valid: z.boolean(), issues: list(issue) });

const delivery = z
  .object({
    state: z.string(),
    external_id: text,
    external_url: text,
    error_code: text,
    error_kind: text,
    recovery_action: text
  })
  .transform(
    (d): OpenPostDelivery => ({
      state: d.state,
      externalId: d.external_id,
      externalUrl: d.external_url,
      errorCode: d.error_code,
      errorKind: d.error_kind,
      recoveryAction: d.recovery_action
    })
  );

const commandRendition = z
  .object({
    id: required,
    social_account_id: required,
    target_key: text,
    platform: required,
    status: required,
    delivery: delivery.nullish()
  })
  .transform(
    (r): OpenPostCommandRendition => ({
      id: r.id,
      socialAccountId: r.social_account_id,
      targetKey: r.target_key,
      platform: r.platform,
      status: r.status,
      delivery: r.delivery ?? null
    })
  );

export const commandSchema = z
  .object({ message: z.string(), publication_id: text, job_id: text, revision: number, renditions: list(commandRendition) })
  .transform(
    (c): OpenPostCommandResult => ({
      message: c.message,
      publicationId: c.publication_id,
      jobId: c.job_id,
      revision: c.revision,
      renditions: c.renditions
    })
  );
