import { ProviderError, type ProviderErrorOptions } from '@formless63/provider-http';

/** Reasons a caller can act on. Everything else is told apart by `kind` alone. */
export type OpenPostErrorCode =
  /** `expectedRevision` is stale: read the publication again, compare, then resubmit. */
  | 'revision_conflict'
  /** The request or the publication was refused as invalid. `validatePublication` lists the issues. */
  | 'validation_failed'
  /** The publication cannot take this command in its current state. */
  | 'invalid_lifecycle_state'
  /** A destination account or provider is not ready to publish. */
  | 'provider_readiness'
  /** The token cannot see the workspace. */
  | 'workspace_access_denied'
  /** The token's role in the workspace is too low. */
  | 'workspace_role_required'
  /** The token is not granted one of the accounts. */
  | 'account_not_granted'
  /** `waitForMedia` reached its deadline while the server was still verifying the upload. */
  | 'media_pending';

/**
 * Every failure of this package. `providerCode` is OpenPost's problem code when the server sent
 * one. The server's error text is never kept: it can quote what was sent.
 */
export class OpenPostError extends ProviderError {
  readonly code: OpenPostErrorCode | null;

  constructor(options: Omit<ProviderErrorOptions, 'provider'>, code: OpenPostErrorCode | null = null) {
    super({ ...options, provider: 'OpenPost' });
    this.code = code;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), code: this.code };
  }
}

/** The actionable reason behind a refusal, from the status and OpenPost's problem code. */
export function codeFor(status: number, providerCode: string | null): OpenPostErrorCode | null {
  switch (providerCode) {
    // Publication commands answer a stale revision with either spelling.
    case 'revision_conflict':
    case 'draft_revision_conflict':
      return 'revision_conflict';
    case 'invalid_lifecycle_state':
    case 'provider_readiness':
    case 'workspace_access_denied':
    case 'workspace_role_required':
    case 'account_not_granted':
      return providerCode;
    case 'workspace_outside_token_scope':
      return 'workspace_access_denied';
    case 'validation_failed':
      return 'validation_failed';
    case 'invalid_input':
      return status === 400 || status === 422 ? 'validation_failed' : null;
    default:
      return status === 422 ? 'validation_failed' : null;
  }
}
