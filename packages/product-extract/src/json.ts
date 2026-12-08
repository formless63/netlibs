/**
 * A bounded JSON reader for untrusted page data. Numbers keep their exact source text
 * (`JsonNumber`), objects have no prototype (a `__proto__` key is plain data), and depth,
 * size and node count are capped. `lenient` accepts what pages commonly get wrong:
 * trailing commas, raw control characters in strings, comment or CDATA wrappers.
 */

/** A JSON number as written in the source, so amounts never pass through a float. */
export class JsonNumber {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
  toString(): string {
    return this.source;
  }
}

export type JsonValue = null | boolean | string | JsonNumber | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

export interface JsonLimits {
  maxLength: number;
  maxDepth: number;
  maxNodes: number;
}

export interface JsonNotes {
  /** Strings dropped (read as null) because they held an escape JSON does not define. */
  invalidEscapes: number;
  /** Strings in which unpaired UTF-16 surrogates were replaced with U+FFFD. */
  loneSurrogates: number;
}

export type JsonResult =
  | { ok: true; value: JsonValue; repaired: boolean; notes: JsonNotes }
  | { ok: false; reason: 'too_large' | 'too_deep' | 'too_many_nodes' | 'syntax' };

class Stop extends Error {
  readonly reason: 'too_deep' | 'too_many_nodes' | 'syntax';
  constructor(reason: 'too_deep' | 'too_many_nodes' | 'syntax') {
    super(reason);
    this.reason = reason;
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_ALL = new RegExp(LONE_SURROGATE.source, 'g');
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** Strips the wrappers pages put around JSON in script tags. */
function unwrap(text: string): { text: string; changed: boolean } {
  let out = text.trim();
  const before = out;
  out = out.replace(/^<!--/, '').replace(/-->$/, '').trim();
  out = out.replace(/^\/\/\s*<!\[CDATA\[/, '').replace(/\/\/\s*\]\]>$/, '').trim();
  out = out.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
  out = out.replace(/;\s*$/, '');
  return { text: out, changed: out !== before };
}

export function parseJson(input: string, limits: JsonLimits, lenient = true): JsonResult {
  if (input.length > limits.maxLength) return { ok: false, reason: 'too_large' };
  const { text, changed } = lenient ? unwrap(input) : { text: input, changed: false };
  let i = 0;
  let nodes = 0;
  let repaired = changed;
  const notes: JsonNotes = { invalidEscapes: 0, loneSurrogates: 0 };

  const fail = (): never => {
    throw new Stop('syntax');
  };
  const space = (): void => {
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || (lenient && (c === 0xa0 || c === 0xfeff))) i++;
      else break;
    }
  };
  const count = (): void => {
    if (++nodes > limits.maxNodes) throw new Stop('too_many_nodes');
  };

  /** A string value; null when it held an escape JSON does not define (lenient mode). */
  const string = (): string | null => {
    // Opening quote already checked.
    i++;
    let out = '';
    let start = i;
    let invalid = false;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 34) {
        out += text.slice(start, i);
        i++;
        if (invalid) {
          notes.invalidEscapes++;
          return null;
        }
        if (LONE_SURROGATE.test(out)) {
          notes.loneSurrogates++;
          out = out.replace(LONE_SURROGATE_ALL, '\uFFFD');
        }
        return out;
      }
      if (c === 92) {
        out += text.slice(start, i);
        const e = text[i + 1];
        i += 2;
        switch (e) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            const hex = text.slice(i, i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            break;
          }
          default:
            if (!lenient || e === undefined) fail();
            // "\'" is an apostrophe written by hand; keep it. "\x41", "\0" and others have no
            // clear meaning in JSON, so the string is dropped.
            if (e === "'") {
              out += "'";
              repaired = true;
            } else invalid = true;
        }
        start = i;
        continue;
      }
      if (c < 0x20) {
        if (!lenient) fail();
        repaired = true;
      }
      i++;
    }
    return fail();
  };

  const value = (depth: number): JsonValue => {
    if (depth > limits.maxDepth) throw new Stop('too_deep');
    space();
    count();
    const c = text[i];
    if (c === '{') {
      i++;
      const obj = Object.create(null) as JsonObject;
      space();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        space();
        if (text[i] !== '"') {
          if (lenient && text[i] === '}') {
            repaired = true;
            i++;
            return obj;
          }
          fail();
        }
        const key = string();
        space();
        if (text[i] !== ':') fail();
        i++;
        const v = value(depth + 1);
        if (key !== null) obj[key] = v;
        space();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return obj;
        }
        fail();
      }
    }
    if (c === '[') {
      i++;
      const list: JsonValue[] = [];
      space();
      if (text[i] === ']') {
        i++;
        return list;
      }
      for (;;) {
        space();
        if (lenient && text[i] === ']') {
          repaired = true;
          i++;
          return list;
        }
        list.push(value(depth + 1));
        space();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return list;
        }
        fail();
      }
    }
    if (c === '"') return string();
    if (text.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (text.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (text.startsWith('null', i)) {
      i += 4;
      return null;
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (m) {
      i += m[0].length;
      return new JsonNumber(m[0]);
    }
    return fail();
  };

  try {
    const result = value(0);
    space();
    if (i !== text.length) fail();
    return { ok: true, value: result, repaired, notes };
  } catch (error) {
    if (error instanceof Stop) return { ok: false, reason: error.reason };
    throw error;
  }
}

/**
 * Converts a value the caller already parsed (for example with `JSON.parse`) into the same
 * shape. JavaScript numbers become their shortest round-trip text, so `12.5` stays "12.5";
 * pass the original text instead when the source might hold more digits than a double keeps.
 */
export function fromJs(input: unknown, limits: JsonLimits): JsonResult {
  let nodes = 0;
  const notes: JsonNotes = { invalidEscapes: 0, loneSurrogates: 0 };
  const wellFormed = (t: string): string => {
    if (!LONE_SURROGATE.test(t)) return t;
    notes.loneSurrogates++;
    return t.replace(LONE_SURROGATE_ALL, '\uFFFD');
  };
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): JsonValue => {
    if (depth > limits.maxDepth) throw new Stop('too_deep');
    if (++nodes > limits.maxNodes) throw new Stop('too_many_nodes');
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return wellFormed(v);
    if (typeof v === 'number') return Number.isFinite(v) ? new JsonNumber(String(v)) : null;
    if (typeof v === 'bigint') return new JsonNumber(v.toString());
    if (v instanceof JsonNumber) return v;
    if (typeof v !== 'object') return null;
    if (seen.has(v)) throw new Stop('syntax');
    seen.add(v);
    if (Array.isArray(v)) {
      const out = v.map((item) => walk(item, depth + 1));
      seen.delete(v);
      return out;
    }
    const out = Object.create(null) as JsonObject;
    for (const key of Object.keys(v)) out[wellFormed(key)] = walk((v as Record<string, unknown>)[key], depth + 1);
    seen.delete(v);
    return out;
  };
  try {
    const value = walk(input, 0);
    return { ok: true, value, repaired: false, notes };
  } catch (error) {
    if (error instanceof Stop) return { ok: false, reason: error.reason };
    throw error;
  }
}

/**
 * Finds `marker` in script text and returns the balanced `{…}` or `[…]` that follows it,
 * without evaluating anything. Strings are skipped so braces inside them do not count.
 */
export function sliceBalanced(text: string, marker: string | RegExp, maxLength: number): string | null {
  let start: number;
  if (typeof marker === 'string') {
    const at = text.indexOf(marker);
    if (at < 0) return null;
    start = at + marker.length;
  } else {
    const m = marker.exec(text);
    if (!m) return null;
    start = m.index + m[0].length;
  }
  while (start < text.length && /\s/.test(text[start]!)) start++;
  const open = text[start];
  if (open !== '{' && open !== '[') return null;
  let depth = 0;
  let quote: string | null = null;
  const end = Math.min(text.length, start + maxLength);
  for (let i = start; i < end; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"') quote = c;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export const isObject = (v: JsonValue | undefined): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof JsonNumber);

export const asList = (v: JsonValue | undefined): JsonValue[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/** Reads a key, falling back to a case-insensitive match (some storefronts write `Offers`). */
export function field(obj: JsonObject, ...keys: string[]): JsonValue | undefined {
  for (const key of keys) {
    const direct = obj[key];
    if (direct !== undefined) return direct;
  }
  const lower = keys.map((k) => k.toLowerCase());
  for (const k of Object.keys(obj)) {
    if (lower.includes(k.toLowerCase())) return obj[k];
  }
  return undefined;
}

/** A string or number as text; null for anything else or blank. */
export function text(v: JsonValue | undefined): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t === '' ? null : t;
  }
  if (v instanceof JsonNumber) return v.source;
  return null;
}
