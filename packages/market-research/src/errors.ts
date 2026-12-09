/** Where a diagnostic points: property names and array indexes from the document root. */
export type DiagnosticPath = (string | number)[];

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

/**
 * One finding about a document. `code` is stable and safe to branch on;
 * `message` is for people and may change. Neither contains input values.
 */
export interface Diagnostic {
  severity: DiagnosticSeverity;
  code: string;
  path: DiagnosticPath;
  message: string;
}

export type MarketResearchErrorKind = 'invalid_input' | 'invalid_packet';

/**
 * Thrown only for programmer errors: building a packet from invalid input, or
 * previewing against a packet that was not produced or verified by this
 * package. Untrusted documents never throw; they return diagnostics.
 */
export class MarketResearchError extends Error {
  readonly kind: MarketResearchErrorKind;
  readonly diagnostics: Diagnostic[];

  constructor(kind: MarketResearchErrorKind, message: string, diagnostics: Diagnostic[] = []) {
    super(message);
    this.name = 'MarketResearchError';
    this.kind = kind;
    this.diagnostics = diagnostics;
  }
}

export function diagnostic(
  severity: DiagnosticSeverity,
  code: string,
  path: DiagnosticPath,
  message: string,
): Diagnostic {
  return { severity, code, path, message };
}

interface SchemaIssue {
  code: string;
  path: PropertyKey[];
  message: string;
  keys?: string[];
}

/** Turns schema issues into diagnostics under `prefix`, without echoing input values. */
export function schemaDiagnostics(issues: readonly SchemaIssue[], prefix: DiagnosticPath = []): Diagnostic[] {
  return issues.flatMap((issue) => {
    const path = [...prefix, ...issue.path.map((part) => (typeof part === 'number' ? part : String(part)))];
    if (issue.code === 'unrecognized_keys') {
      // One diagnostic per key; the key is in the path, not the message.
      return (issue.keys ?? []).map((key) => diagnostic('error', 'unrecognized_field', [...path, key], 'Unrecognized field'));
    }
    const code = issue.code === 'invalid_type' && issue.message.endsWith('received undefined') ? 'missing_field' : 'invalid_field';
    return [diagnostic('error', code, path, issue.message)];
  });
}
