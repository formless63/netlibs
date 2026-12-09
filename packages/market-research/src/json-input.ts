import { diagnostic, type Diagnostic } from './errors.ts';

/** Default cap on JSON text accepted by the parse and preview functions, in UTF-16 code units. */
export const DEFAULT_MAX_INPUT_LENGTH = 10_000_000;

/** Deepest array/object nesting accepted. Valid documents need about a dozen levels. */
export const MAX_INPUT_DEPTH = 64;

/** Nesting depth of JSON text, scanning outside strings. Stops counting once past `limit`. */
function textDepth(text: string, limit: number): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charCodeAt(index);
    if (inString) {
      if (char === 0x5c) index += 1; // backslash: skip the escaped character
      else if (char === 0x22) inString = false;
    } else if (char === 0x22) inString = true;
    else if (char === 0x5b || char === 0x7b) {
      depth += 1;
      if (depth > deepest) deepest = depth;
      if (deepest > limit) return deepest;
    } else if (char === 0x5d || char === 0x7d) depth -= 1;
  }
  return deepest;
}

/** Nesting depth of a value, iteratively. Cycles count as too deep. Stops once past `limit`. */
export function valueDepth(value: unknown, limit: number): number {
  const pending: [unknown, number][] = [[value, 0]];
  let deepest = 0;
  while (pending.length > 0) {
    const [item, depth] = pending.pop()!;
    if (typeof item !== 'object' || item === null) continue;
    const level = depth + 1;
    if (level > deepest) deepest = level;
    if (deepest > limit) return deepest;
    for (const member of Array.isArray(item) ? item : Object.values(item)) pending.push([member, level]);
  }
  return deepest;
}

const tooDeep = (): Diagnostic =>
  diagnostic('error', 'input_too_deep', [], `Input is nested more than ${MAX_INPUT_DEPTH} levels deep`);

/** Accepts JSON text or an already-parsed value. Never throws. */
export function readJsonInput(
  input: unknown,
  maxLength: number,
): { ok: true; value: unknown } | { ok: false; diagnostic: Diagnostic } {
  if (typeof input !== 'string') {
    return valueDepth(input, MAX_INPUT_DEPTH) > MAX_INPUT_DEPTH ? { ok: false, diagnostic: tooDeep() } : { ok: true, value: input };
  }
  if (input.length > maxLength) {
    return { ok: false, diagnostic: diagnostic('error', 'input_too_large', [], `Input is longer than ${maxLength} characters`) };
  }
  if (textDepth(input, MAX_INPUT_DEPTH) > MAX_INPUT_DEPTH) return { ok: false, diagnostic: tooDeep() };
  try {
    return { ok: true, value: JSON.parse(input) as unknown };
  } catch {
    return { ok: false, diagnostic: diagnostic('error', 'invalid_json', [], 'Input is not valid JSON') };
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
