# @formless63/victoriametrics-client

Read-only clients for [VictoriaMetrics](https://docs.victoriametrics.com/) (PromQL, through its
Prometheus-compatible query API) and [VictoriaLogs](https://docs.victoriametrics.com/victorialogs/) (LogsQL).

```ts
import { createVictoriaLogsClient, createVictoriaMetricsClient, promString } from '@formless63/victoriametrics-client';

const metrics = createVictoriaMetricsClient({ baseUrl: 'https://metrics.example.com' });
const up = await metrics.instant(`up{host=${promString(host)}}`);
const cpu = await metrics.range('rate(node_cpu_seconds_total[5m])', { start, end, stepSeconds: 60 });

const logs = createVictoriaLogsClient({ baseUrl: 'https://logs.example.com' });
const errors = await logs.query('_time:1h error', { limit: 100 });
```

## API

- `instant(query, { time? })`: `/api/v1/query`. A vector becomes samples `{ labels, time, value }`; a scalar is one
  sample with no labels.
- `range(query, { start, end, stepSeconds })`: `/api/v1/query_range`, series of `[unixSeconds, value]` points.
- Values arrive as strings; they become numbers, and `NaN` and infinities are left out.
- `query(logsql, { start?, end?, limit? })`: `/select/logsql/query`, records as flat string maps (`_time`,
  `_msg`, `_stream`, fields). Lines that are not JSON objects are left out and reported to `onSkipped`.
- `hits(logsql, { start, end, stepSeconds, fields? })`: counts per time bucket, grouped by `fields`.
- `fieldValues(logsql, { field, start?, end?, limit? })`: distinct values with hit counts.
- `promString`, `promRegexLiteral`, `logsqlString` and `logsqlRegexLiteral` quote values for queries.

Parameters are sent as a POST form body, never in the URL, so queries do not land in proxy logs or hit URL
length limits. Nothing here can write, delete or reach an admin endpoint. A base URL may carry a path prefix,
e.g. `/select/0/prometheus` on a cluster.

## Errors

Every failure is a `VictoriaError` (a `ProviderError`, `provider` `VictoriaMetrics` or `VictoriaLogs`) with
`kind`, `status` and `operation` (`query.instant`, `query.range`, `logs.query`, `logs.hits`,
`logs.fieldValues`).

- A rejected query (HTTP 400 or 422, or `status: "error"` in a 200 answer) is `invalid_request` with
  `code: 'bad_query'` and the store's `errorType` as `providerCode`. The store's error text is in the message.
- A success answer in the wrong shape is `invalid_response`.

## Credential safety

No credential is needed for a store on a private network. For one behind vmauth or `-httpAuth.*`, pass
`auth: { bearerToken }` or `auth: { username, password }`: it is sent only in the `Authorization` header.
https is required; `allowHttpHost` (for example `isPrivateHost` from `provider-http`) permits plain http to
chosen hosts, and is ignored when `auth` is set. Redirects are refused, and errors hold no URLs, queries or
credentials.

## Limitations

- `query` without `limit` returns every match; a result over `maxResponseBytes` (default 5 MB) is an error.
- Only the endpoints above are wrapped: no series, labels or metadata APIs, no export.
- Shapes follow the Prometheus HTTP API and VictoriaLogs docs; verified against stubs.
