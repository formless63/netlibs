import { z } from 'zod';

import { createTransport, type RequestOptions, type VictoriaOptions, type VictoriaTransport } from './http.ts';

/** One log entry or `stats` row: `_time`, `_msg`, `_stream`, `_stream_id` and any fields. */
export type LogRecord = Record<string, string>;

export interface HitsSeries {
  fields: Record<string, string>;
  /** Bucket starts as ISO strings, ascending. */
  timestamps: string[];
  values: number[];
  total: number;
}

export interface FieldValue {
  value: string;
  hits: number;
}

export interface TimeWindow extends RequestOptions {
  start?: Date;
  end?: Date;
}

export interface LogsQueryOptions extends TimeWindow {
  /** Strongly advised: without one the store returns every match, which may exceed the size limit. */
  limit?: number;
}

export interface HitsOptions extends RequestOptions {
  start: Date;
  end: Date;
  /** Rounded to whole seconds, at least 1. */
  stepSeconds: number;
  /** Group the counts by these fields. */
  fields?: string[];
}

export interface FieldValuesOptions extends TimeWindow {
  field: string;
  limit?: number;
}

/** VictoriaLogs' LogsQL query API. */
export interface VictoriaLogsClient {
  /** `/select/logsql/query`. */
  query(logsql: string, options?: LogsQueryOptions): Promise<LogRecord[]>;
  /** `/select/logsql/hits`: match counts per time bucket. */
  hits(logsql: string, options: HitsOptions): Promise<HitsSeries[]>;
  /** `/select/logsql/field_values`: distinct values of one field, with counts. */
  fieldValues(logsql: string, options: FieldValuesOptions): Promise<FieldValue[]>;
}

export const DEFAULT_LOGS_TIMEOUT_MS = 10_000;

const hitsSchema = z.object({
  hits: z.array(
    z.object({
      fields: z.record(z.string(), z.string()).optional(),
      timestamps: z.array(z.string()).optional(),
      values: z.array(z.number()).optional(),
      total: z.number().optional()
    })
  )
});
const fieldValuesSchema = z.object({ values: z.array(z.object({ value: z.string(), hits: z.number() })) });

function flatRecord(value: unknown): LogRecord | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record: LogRecord = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'string') record[key] = raw;
    else if (typeof raw === 'number' || typeof raw === 'boolean') record[key] = String(raw);
  }
  return record;
}

/** Parses newline-delimited JSON objects. Lines that are not objects are reported, then skipped. */
export function parseNdjson(text: string, onSkipped?: (info: { line: number }) => void): LogRecord[] {
  const records: LogRecord[] = [];
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    let record: LogRecord | null = null;
    try {
      record = flatRecord(JSON.parse(line));
    } catch {
      // Reported below.
    }
    if (record === null) onSkipped?.({ line: index + 1 });
    else records.push(record);
  });
  return records;
}

export interface VictoriaLogsOptions extends VictoriaOptions {
  /** Told about response lines that were not JSON objects and were left out. */
  onSkipped?: (info: { operation: string; line: number }) => void;
}

function window(transport: VictoriaTransport, options: TimeWindow): { start?: string; end?: string } {
  const iso = (label: string, date: Date | undefined): string | undefined => {
    if (date === undefined) return undefined;
    if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
      throw transport.error({ kind: 'invalid_input', message: `the ${label} time is not a valid date` });
    }
    return date.toISOString();
  };
  const start = iso('start', options.start);
  const end = iso('end', options.end);
  return { ...(start ? { start } : {}), ...(end ? { end } : {}) };
}

function checkLimit(transport: VictoriaTransport, limit: number | undefined): string | undefined {
  if (limit === undefined) return undefined;
  if (!Number.isSafeInteger(limit) || limit <= 0) throw transport.error({ kind: 'invalid_input', message: 'the limit must be a positive integer' });
  return String(limit);
}

/** Creates a read-only client for VictoriaLogs. */
export function createVictoriaLogsClient(options: VictoriaLogsOptions): VictoriaLogsClient {
  const transport = createTransport('VictoriaLogs', options, DEFAULT_LOGS_TIMEOUT_MS);

  async function json<T>(operation: string, text: string, schema: z.ZodType<T>): Promise<T> {
    const unexpected = (what: string) =>
      transport.error({ kind: 'invalid_response', message: `VictoriaLogs answered ${operation} with ${what}`, operation });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw unexpected('something that is not JSON');
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw unexpected('an unexpected shape');
    return parsed.data;
  }

  return {
    async query(logsql, request = {}) {
      const operation = 'logs.query';
      const text = await transport.post(
        operation,
        '/select/logsql/query',
        { query: logsql, limit: checkLimit(transport, request.limit), ...window(transport, request) },
        request
      );
      return parseNdjson(text, ({ line }) => options.onSkipped?.({ operation, line }));
    },

    async hits(logsql, request) {
      const operation = 'logs.hits';
      if (!Number.isFinite(request.stepSeconds) || request.stepSeconds <= 0) {
        throw transport.error({ kind: 'invalid_input', message: 'the hits step must be positive' });
      }
      const text = await transport.post(
        operation,
        '/select/logsql/hits',
        {
          query: logsql,
          ...window(transport, request),
          step: `${Math.max(1, Math.round(request.stepSeconds))}s`,
          field: request.fields ?? []
        },
        request
      );
      const body = await json(operation, text, hitsSchema);
      return body.hits.map((row) => {
        const values = row.values ?? [];
        return {
          fields: row.fields ?? {},
          timestamps: row.timestamps ?? [],
          values,
          total: row.total ?? values.reduce((sum, value) => sum + value, 0)
        };
      });
    },

    async fieldValues(logsql, request) {
      const operation = 'logs.fieldValues';
      if (typeof request.field !== 'string' || request.field === '') {
        throw transport.error({ kind: 'invalid_input', message: 'a field name is required' });
      }
      const text = await transport.post(
        operation,
        '/select/logsql/field_values',
        { query: logsql, field: request.field, limit: checkLimit(transport, request.limit), ...window(transport, request) },
        request
      );
      return (await json(operation, text, fieldValuesSchema)).values;
    }
  };
}

/** Quotes a value as a LogsQL string literal, which takes JSON escapes. */
export function logsqlString(value: string): string {
  return JSON.stringify(value);
}

/** Escapes a literal for a LogsQL `~"regex"` filter (RE2), then quotes it. */
export function logsqlRegexLiteral(value: string): string {
  return logsqlString(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}
