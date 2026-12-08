import { createHash } from 'node:crypto';
import { MarketResearchError } from './errors.ts';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** True when `text` has no unpaired UTF-16 surrogates, so it can be encoded and hashed. */
export function isWellFormed(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}

/** `isWellFormed` for every string and key inside a JSON value. Iterative, so deep values cannot overflow the stack. */
export function isWellFormedDeep(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === 'string') {
      if (!isWellFormed(item)) return false;
    } else if (Array.isArray(item)) {
      pending.push(...item);
    } else if (typeof item === 'object' && item !== null) {
      for (const [key, member] of Object.entries(item)) {
        if (!isWellFormed(key)) return false;
        pending.push(member);
      }
    }
  }
  return true;
}

/** Deeper than this, `canonicalJson` refuses; validated documents are far shallower. */
const MAX_CANONICAL_DEPTH = 256;

function refuse(message: string): never {
  throw new MarketResearchError('invalid_input', message);
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function write(value: unknown, depth: number): string {
  if (depth > MAX_CANONICAL_DEPTH) refuse('canonical JSON input is nested too deeply');
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) refuse('canonical JSON needs finite numbers');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (!isWellFormed(value)) refuse('canonical JSON needs well-formed strings');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => write(item === undefined ? null : item, depth + 1)).join(',')}]`;
  }
  if (typeof value === 'object') {
    if (!isPlainObject(value)) refuse('canonical JSON needs plain objects');
    const record = value as Record<string, unknown>;
    const members: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const member = record[key];
      if (member === undefined) continue;
      if (!isWellFormed(key)) refuse('canonical JSON needs well-formed keys');
      members.push(`${JSON.stringify(key)}:${write(member, depth + 1)}`);
    }
    return `{${members.join(',')}}`;
  }
  return refuse(`canonical JSON cannot represent a ${typeof value}`);
}

/**
 * Canonical JSON for hashing: object keys sorted by UTF-16 code unit, no
 * whitespace, `undefined` members dropped, numbers and strings as
 * `JSON.stringify` writes them. For the JSON values this package hashes
 * (finite numbers, well-formed strings, plain objects) this is the RFC 8785
 * form. Throws `MarketResearchError` (`invalid_input`) for anything else:
 * non-finite numbers, unpaired surrogates, `bigint`, functions, class
 * instances such as `Date` or `Map`, or nesting deeper than 256.
 */
export function canonicalJson(value: unknown): string {
  return write(value, 0);
}

/** Lowercase hex SHA-256 of the canonical JSON of `value`. */
export function sha256Hex(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
