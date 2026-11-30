import { z } from 'zod';

import { createTransport, type RequestOptions, type VictoriaOptions, type VictoriaTransport } from './http.ts';

export type MetricLabels = Record<string, string>;

export interface InstantSample {
  labels: MetricLabels;
  /** Unix seconds. */
  time: number;
  value: number;
}

export interface RangeSeries {
  labels: MetricLabels;
  /** `[unixSeconds, value]`, ascending. Non-finite values are left out. */
  points: Array<[number, number]>;
}

export interface InstantQueryOptions extends RequestOptions {
  /** Evaluation time; the store's "now" by default. */
  time?: Date;
}

export interface RangeQueryOptions extends RequestOptions {
  start: Date;
  end: Date;
  /** Rounded to whole seconds, at least 1. */
  stepSeconds: number;
}

/** A Prometheus-compatible query API: VictoriaMetrics, or Prometheus itself. */
export interface VictoriaMetricsClient {
  /** `/api/v1/query`. A scalar result is one sample with no labels. */
  instant(query: string, options?: InstantQueryOptions): Promise<InstantSample[]>;
  /** `/api/v1/query_range`. */
  range(query: string, options: RangeQueryOptions): Promise<RangeSeries[]>;
}

export const DEFAULT_METRICS_TIMEOUT_MS = 8_000;

const sample = z.tuple([z.number(), z.string()]);
const envelope = z.object({
  status: z.string(),
  error: z.string().optional(),
  errorType: z.string().optional(),
  data: z.object({ resultType: z.string(), result: z.unknown() }).optional()
});
const vector = z.array(z.object({ metric: z.record(z.string(), z.string()), value: sample }));
const matrix = z.array(z.object({ metric: z.record(z.string(), z.string()), values: z.array(sample) }));

/** Values arrive as strings, `NaN` and `+Inf` included. */
function finite(raw: string): number | null {
  const value = Number(raw);
  return raw.trim() !== '' && Number.isFinite(value) ? value : null;
}

function checkDate(transport: VictoriaTransport, label: string, date: Date): number {
  const ms = date instanceof Date ? date.getTime() : Number.NaN;
  if (!Number.isFinite(ms)) throw transport.error({ kind: 'invalid_input', message: `the ${label} time is not a valid date` });
  return ms;
}

/** Creates a read-only client for VictoriaMetrics' Prometheus query API. */
export function createVictoriaMetricsClient(options: VictoriaOptions): VictoriaMetricsClient {
  const transport = createTransport('VictoriaMetrics', options, DEFAULT_METRICS_TIMEOUT_MS);

  async function query(
    operation: string,
    path: string,
    form: Record<string, string | undefined>,
    request: RequestOptions
  ): Promise<{ resultType: string; result: unknown }> {
    const text = await transport.post(operation, path, form, request);
    const unexpected = (what: string) =>
      transport.error({ kind: 'invalid_response', message: `VictoriaMetrics answered ${operation} with ${what}`, operation });
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw unexpected('something that is not JSON');
    }
    const parsed = envelope.safeParse(json);
    if (!parsed.success) throw unexpected('an unexpected envelope');
    if (parsed.data.status !== 'success') {
      throw transport.error({
        kind: 'invalid_request',
        code: 'bad_query',
        message: `VictoriaMetrics could not run ${operation}: ${transport.safeText(parsed.data.error ?? 'no reason given', 300)}`,
        operation,
        providerCode: parsed.data.errorType ?? null
      });
    }
    if (parsed.data.data === undefined) throw unexpected('success but no data');
    return parsed.data.data;
  }

  return {
    async instant(promql, request = {}) {
      const operation = 'query.instant';
      const time = request.time === undefined ? undefined : String(checkDate(transport, 'query', request.time) / 1000);
      const data = await query(operation, '/api/v1/query', { query: promql, time }, request);
      if (data.resultType === 'scalar') {
        const scalar = sample.safeParse(data.result);
        if (!scalar.success) {
          throw transport.error({ kind: 'invalid_response', message: 'VictoriaMetrics answered with an unreadable scalar', operation });
        }
        const value = finite(scalar.data[1]);
        return value === null ? [] : [{ labels: {}, time: scalar.data[0], value }];
      }
      const rows = vector.safeParse(data.result);
      if (data.resultType !== 'vector' || !rows.success) {
        throw transport.error({
          kind: 'invalid_response',
          message: `VictoriaMetrics answered ${operation} with a ${data.resultType} result, not a vector`.slice(0, 200),
          operation
        });
      }
      return rows.data.flatMap((row) => {
        const value = finite(row.value[1]);
        return value === null ? [] : [{ labels: row.metric, time: row.value[0], value }];
      });
    },

    async range(promql, request) {
      const operation = 'query.range';
      const start = checkDate(transport, 'start', request.start);
      const end = checkDate(transport, 'end', request.end);
      if (!Number.isFinite(request.stepSeconds) || request.stepSeconds <= 0) {
        throw transport.error({ kind: 'invalid_input', message: 'the range step must be positive' });
      }
      const data = await query(
        operation,
        '/api/v1/query_range',
        {
          query: promql,
          start: String(Math.floor(start / 1000)),
          end: String(Math.floor(end / 1000)),
          step: `${Math.max(1, Math.round(request.stepSeconds))}s`
        },
        request
      );
      const rows = matrix.safeParse(data.result);
      if (data.resultType !== 'matrix' || !rows.success) {
        throw transport.error({
          kind: 'invalid_response',
          message: `VictoriaMetrics answered ${operation} with a ${data.resultType} result, not a matrix`.slice(0, 200),
          operation
        });
      }
      return rows.data.map((row) => ({
        labels: row.metric,
        points: row.values.flatMap(([time, raw]): Array<[number, number]> => {
          const value = finite(raw);
          return value === null ? [] : [[time, value]];
        })
      }));
    }
  };
}

/** Quotes a value for a PromQL label matcher: `host=${promString(name)}`. */
export function promString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

/** Escapes a literal for a PromQL regex matcher (`=~`), then quotes it. */
export function promRegexLiteral(value: string): string {
  return promString(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}
