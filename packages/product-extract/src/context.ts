import type { AdapterContext } from './candidate.ts';
import { currencyCode, currencyFromText, decimalFromMinorUnits, decimalFromNumberText, decimalFromPriceText } from './decimal.ts';
import { JsonNumber, parseJson, sliceBalanced, type JsonValue } from './json.ts';
import { schemaCandidates } from './jsonld.ts';
import type { Limits } from './limits.ts';
import type { Diagnostic, DiagnosticCode } from './types.ts';
import { resolveUrl } from './url.ts';
import { availabilityFrom, statedQuantity } from './values.ts';

export class Diagnostics {
  readonly list: Diagnostic[] = [];
  #dropped = 0;
  readonly #max: number;
  constructor(max: number) {
    this.#max = max;
  }
  add(code: DiagnosticCode, message: string, locator: string | null = null): void {
    if (this.list.length < this.#max - 1) this.list.push({ code, message, locator });
    else this.#dropped++;
  }
  finish(): Diagnostic[] {
    if (this.#dropped > 0) this.list.push({ code: 'limit_reached', message: `${this.#dropped} more diagnostics omitted`, locator: null });
    return this.list;
  }
}

export interface ContextOptions {
  baseUrl: string | null;
  limits: Limits;
  diagnostics: Diagnostics;
  decimalSeparator: '.' | ',' | undefined;
}

export function createContext(options: ContextOptions): AdapterContext {
  const { limits, diagnostics, baseUrl } = options;
  const jsonLimits = { maxLength: limits.maxJsonLength, maxDepth: limits.maxJsonDepth, maxNodes: limits.maxJsonNodes };
  const ctx: AdapterContext = {
    limits,
    parseJson(text, locator) {
      const result = parseJson(text, jsonLimits);
      if (!result.ok) {
        diagnostics.add(result.reason === 'syntax' ? 'malformed_json' : 'limit_reached', `JSON not read (${result.reason})`, locator);
        return null;
      }
      if (result.repaired) diagnostics.add('json_repaired', 'JSON read after repairing common mistakes', locator);
      return result.value;
    },
    parseJsonAfter(text, marker, locator) {
      const slice = sliceBalanced(text, marker, limits.maxJsonLength);
      return slice === null ? null : ctx.parseJson(slice, locator);
    },
    amount(value) {
      if (value instanceof JsonNumber) return decimalFromNumberText(value.source);
      if (typeof value !== 'string') return null;
      return decimalFromNumberText(value) ?? decimalFromPriceText(value, { decimalSeparator: options.decimalSeparator });
    },
    minorUnits(value, digits) {
      const t = value instanceof JsonNumber ? value.source : typeof value === 'string' ? value.trim() : null;
      return t === null ? null : decimalFromMinorUnits(t, digits);
    },
    currency(value) {
      if (!value) return null;
      return currencyCode(value) ?? currencyFromText(value);
    },
    availability: availabilityFrom,
    quantity: statedQuantity,
    resolveUrl(href, locator) {
      if (!href) return null;
      const r = resolveUrl(href, baseUrl);
      if (r.ok) return r.url;
      diagnostics.add(r.problem, r.problem === 'unsupported_url_scheme' ? 'URL scheme refused' : 'URL not usable', locator);
      return null;
    },
    schemaProduct(node: JsonValue, method, locator) {
      return schemaCandidates([{ value: node, locator }], ctx, method === 'microdata' ? 'microdata' : 'json-ld').map((c) => ({ ...c, method }));
    },
    diagnostic(code, message, locator = null) {
      diagnostics.add(code, message, locator);
    },
  };
  return ctx;
}
