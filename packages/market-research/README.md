# @formless63/market-research

Hand research tasks to an outside researcher or an AI agent, take their answer back safely, and summarize the
price evidence exactly. For merchandise, purchasing, competitor products, collectibles, equipment or any other
market. Experimental: the formats are versioned, but this is 0.x.

- **Packets** describe what to research: subjects as namespaced references, questions, constraints and the
  facts you already know. Each packet has a content-derived id and hash.
- **Results** come back as JSON. They keep sources (evidence), what sources say (facts), what the researcher
  concludes (claims), comparable prices, estimates, demand, liquidity, risks and open questions apart.
- **Previews** check a result against its packet without changing anything, accept the usable records and
  explain the rest.
- **Summaries** give exact medians and ranges per kind of evidence and currency.

Pure TypeScript; the only dependencies are `zod` and `@formless63/exact-decimal`. No database, network, model
API or clock: you pass `createdAt`, and you store packets and results. Node 22+ and Bun (hashing uses `node:crypto`).

```ts
import {
  createResearchPacket,
  previewResult,
  renderResearchPrompt,
  summarizeComparables,
} from '@formless63/market-research';

const packet = createResearchPacket({
  createdAt: new Date(),
  tasks: [
    {
      subject: { namespace: 'inventory', id: 'item-42' },
      title: 'Brass desk lamp, blue shade',
      questions: ['What do comparable lamps sell for?'],
      constraints: { currencies: ['USD'] },
      knownFacts: [{ key: 'asking_price', value: '42.00', source: { label: 'Own catalog' } }],
    },
  ],
});
store(packet); // keep it: results are checked against it

const prompt = renderResearchPrompt(packet); // plain text for an agent or a person

const preview = previewResult(packet, pastedJson); // never throws on bad input
preview.status; // 'accepted' | 'partial' | 'rejected'
preview.diagnostics; // [{ severity, code, path, message }]
preview.result; // the accepted part as a valid result document, or null

// Per-unit prices (the default) need an explicit lotSize; 'listing' takes prices as listed.
const summary = summarizeComparables(
  preview.accepted.flatMap((record) => record.comparables),
  { basis: 'listing', groupBy: ['market'] },
);
summary.groups[0]; // { kind: 'sold', currency: 'USD', dimensions: { market: '…' }, count, unknownPriceCount, median, min, max, warnings }
```

`researchResultJsonSchema()`, `researchPacketJsonSchema()` and `comparableJsonSchema()` return JSON Schema
(draft 2020-12) for agents and form builders. The prompt includes the result schema for agents.

## Identity, retries and time

| Field | Meaning |
| --- | --- |
| `packet.id` | `mrp_` + the first 128 bits of the SHA-256 of what is asked: each task's id, subject, related references and requested sections. |
| `packet.contentHash` | `sha256:` + the SHA-256 of everything else too (titles, questions, constraints, known facts, instructions, metadata). |
| `packet.createdAt` | Your clock, recorded, never hashed. Making the same packet twice gives the same id and hash. |
| `task.id` | Yours, or `t_` + 16 hex digits of the subject's hash. |
| `result.packet` | `{ id, contentHash }` copied from the packet. A different id is `packet_mismatch`; the same id with another hash is `stale_packet` (the packet changed after the research was requested). Both reject the result. |
| `result.resultId` | Chosen by the researcher. A retry of the same work keeps it. |
| `preview.resultHash` | SHA-256 of the submitted document as the schemas normalize it (trimmed text, defaults filled in), without `completedAt`. Key order, whitespace and omitted defaults do not change it, and previewing `preview.result` again gives the same hash when every record and evidence entry was used. `null` when the document cannot be hashed (for example unpaired surrogates in a rejected part). |
| `result.completedAt` | The researcher's clock. Not part of `resultHash`, so a resent result is still recognized. |

Hashes use canonical JSON: keys sorted by UTF-16 code unit, no whitespace, numbers and strings as
`JSON.stringify` writes them (RFC 8785 for these values). `canonicalJson` is exported; it throws
`MarketResearchError` (`invalid_input`) for non-finite numbers, unpaired surrogates, `bigint`, functions,
class instances such as `Date` or `Map`, and nesting deeper than 256.

`compareSubmissions(stored, incoming)` with `{ resultId, resultHash }` says `identical` (a retry: store once),
`conflict` (same `resultId`, different content: refuse, results are immutable) or `distinct`.

Dates are `YYYY-MM-DD` or RFC 3339 date-times with an offset. A date-only value counts as midnight UTC when
compared.

## Facts and claims

- **Evidence** (top level of a result) is each source once: kind, URL or locator, `retrievedAt` (required;
  `null` means not recorded and warns), excerpt, an optional hash of a retained copy, and optional `access`,
  `retention` and `usage` restrictions.
- **Facts** are what a source says. A fact must cite evidence and has no confidence. A fact that cites only
  `researcher_note` evidence is rejected: it is a claim.
- **Claims** are the researcher's conclusions, with a confidence (0 to 1, or null) and the evidence, facts and
  comparables they rest on. A claim resting on nothing is accepted with an `unsupported_claim` warning.
- **Known facts** in a packet are what the requester already knew, with a source label.

## Comparables

| `kind` | Meaning |
| --- | --- |
| `sold` | A completed sale. An undisclosed price (an accepted best offer) is `price: null`, `priceCertainty: "unknown"`. |
| `asking` | An active listing's asking price. Never counted as sold. |
| `retail` | A new-item retail offer. |
| `estimate` | A third-party valuation or price guide. The researcher's own estimates go in `estimates`. |

Prices are non-negative decimal strings (`"1234.50"`; no sign, exponent, grouping or leading zeros; up to 30
integer digits and 12 places) in an ISO 4217 currency. A comparable also carries `lotSize` (units the price
covers, `null` when not stated), `shipping` (`unknown`, `included`, `free` or `charged` with an amount),
`sampleSize` for aggregate rows, condition, variant, market, region, sale type, observation and sale dates,
evidence, a match rating with reasons and differences, and `included` with an `exclusionReason`.

- `createManualComparable(formInput)` builds one from text fields: every text field blank (kind and currency
  aside) is `empty`; a blank price is invalid unless `priceUnknown`; blank shipping is unknown, `"0"` is free.
- `normalizeComparablePrice(c, { basis, price })`: `basis: 'unit'` (default) divides by an explicit `lotSize`
  and refuses an unstated one; `'listing'` takes the price as listed. `price: 'delivered'` adds charged
  shipping and refuses unknown shipping.
- `filterComparables(list, filter)` by kind, currency, market, condition, minimum match quality, and an
  inclusive date range (`from`, `to`; a date-only `to` includes that whole UTC day). Researcher-excluded
  comparables are dropped unless `includeExcluded`. Every drop has a reason. A malformed `from` or `to` throws
  `MarketResearchError` (`invalid_input`).
- `dedupeComparables(list)`: the same kind and URL (ignoring `#fragment` and a trailing `/`, plus sale date
  for sales), or with no URL the same kind, market, price, currency, lot size, condition and date. First wins.
- `summarizeComparables(list, options)` dedupes, filters, normalizes and groups. Kind and currency always
  split groups; `groupBy` adds `market`, `region`, `condition`, `variant`, `matchQuality`, `priceCertainty` or
  `saleType`. Unknown prices are counted in `unknownPriceCount`, never priced. Warnings: `small_sample` (fewer
  than `minSampleSize`, default 5), `single_observation`, `no_priced_observations`, `approximate_prices`,
  `aggregate_observations`, `rounded_unit_prices`, and on the `listing` basis `mixed_lot_sizes` (lot sizes
  differ, or some are unstated) or `lot_sizes_unknown` (none is stated).

### Exact arithmetic

Money is `bigint` with a scale inside (`@formless63/exact-decimal`), never a float, so values beyond 2^53 stay exact. A median of an even
count is the exact midpoint of the middle two: it needs at most one more decimal place, so it is never rounded
(`10.01` and `10.02` give `10.015`; `10.00` and `30.00` give `20.00`). A per-unit price keeps
`max(places in the price, 2) + 6` decimal places at most: it is exact when it terminates within that
(`10.00 / 16` is `0.625`, `1 / 1000000` is `0.000001`), and otherwise rounded half up there (`10.00 / 3` is
`3.33333333`) and the group warns `rounded_unit_prices`. Lot sizes are at most 1,000,000, so a positive price
never becomes zero. There are no
means, currency conversions, fees or profit calculations.

## Previews

`previewResult(packet, input)` takes JSON text or a parsed value and returns diagnostics with a stable `code`,
a `severity` and a `path`. It throws `MarketResearchError` (`invalid_packet`) only when `packet` itself was
altered; use `parseResearchPacket` on stored packets.

- **Whole result rejected:** `invalid_json`, `input_too_large` (`maxInputLength`, default 10,000,000
  characters), `input_too_deep` (more than 64 levels of nesting, as text or as a value), `invalid_result`, `legacy_format`, `unsupported_format`, `version_mismatch`, `packet_mismatch`,
  `stale_packet`, `no_records`, and schema errors in the envelope.
- **Record rejected** (others still accepted): schema errors (`invalid_field`, `missing_field`,
  `unrecognized_field` with the field name in the path; text with unpaired surrogates is an `invalid_field`), `unknown_task`, `conflicting_reference` (subject and task disagree),
  `duplicate_record`, `duplicate_id`, `duplicate_comparable_id`, `unknown_evidence`,
  `invalid_evidence_reference` (cites invalid or `conflicting_evidence`), `unknown_fact`, `unknown_comparable`,
  `fact_without_source`.
- **Warnings:** `duplicate_evidence`, `retrieval_date_missing`, `evidence_unlocatable`, `unsupported_claim`,
  `uncited_comparable`, `duplicate_comparable`, `outside_constraints`. **Notes:** `unknown_sale_price`,
  `match_unrated`, `requested_sections_missing`, `missing_task`.

The status is `accepted` when every task has a complete, accepted record; `partial` when anything was
accepted; `rejected` otherwise. `describePreview(preview)` gives a one-line summary.

## Packets in bulk and prompts

`createResearchBatches(tasks, { maxTasksPerPacket, createdAt })` splits tasks into packets in order and
refuses a subject repeated anywhere in the batch. `renderResearchPrompt(packet, { audience, sections, extra,
includeSchema, includePacket })` renders instructions for an `agent` (JSON only, with schema) or a `person`;
replace any of `role`, `identity`, `facts`, `evidence`, `comparables`, `estimates`, `uncertainty`, `output`, or
remove it with `null`.

## Errors

Untrusted input never throws: parsing, previews and upgrades return diagnostics, and messages never repeat
input values.
`createResearchPacket` and `createResearchBatches` throw `MarketResearchError` with `kind: 'invalid_input'`
and `diagnostics` for invalid input.

## Migrating from v1

The original research packet format (version 1.0) had `packetVersion`, `promptVersion` and `schemaVersion`
of `"1.0"`, a free-form `packetId` from a 32-bit digest that included `createdAt`, and `records` with a
`reference` of `{ entityType, <name>Id }` plus optional `product`, `variant` and `listing` references and
`sourceFacts`. Results had `resultVersion` and per-record `claims`, `marketEstimates`, `comparables` with
numeric prices and `evidenceType` (`active_asking`, `completed_sale`, `retail_offer`), `risks`, `citations`
and `diagnostics`.

```ts
const packet = upgradeLegacyPacket(v1Packet, { namespaceFor: (entityType) => entityType });
const result = packet.ok ? upgradeLegacyResult(v1Result, packet.value) : null;
```

| v1 | v2 |
| --- | --- |
| `packetId` (32-bit digest, changes with `createdAt`) | `id` + `contentHash` (SHA-256, independent of `createdAt`); the old id is kept in `metadata.legacyPacketId` |
| `{ entityType, <name>Id }` | `{ namespace, id }`; the namespace is `namespaceFor(entityType)`, default the lowercased type |
| a record per reference | a task per reference; `product`/`variant`/`listing` become `related` with those roles |
| `sourceFacts` | `knownFacts` with a `source` label and URL |
| `citations` (per record) | `evidence` (per result); `retrievedAt` becomes `null` when missing |
| `claims` with `field` | `claims` with `key`, `confidence` and `basis.evidenceIds` |
| `marketEstimates` `market_value`/`sale_price` | `estimates` with decimal strings; without a currency they stay claims |
| `marketEstimates` `demand`/`liquidity` | claims `legacy.demand` / `legacy.liquidity` (v1 had no level) |
| `comparables` `active_asking`/`completed_sale`/`retail_offer` | `asking`/`sold`/`retail`, prices as decimal strings, shipping `0` as `free` and missing as `unknown`, `lotSize: null` |
| status `valid`/`partial`/`invalid` | `complete`/`partial`/`failed` |
| `diagnostics` in records | `issues`; validation diagnostics now come from `previewResult` |

Changed behaviour: amounts are strings, not numbers, and are no longer limited to two places or 12 digits;
unknown fields are refused; and a result answering an
older revision of a packet is `stale_packet` instead of being accepted. Validation-request tracking for user
interfaces and server batching are not part of this package.

## Limitations

No currency conversion, fees, taxes or profitability. No fetching, crawling or model calls. A whole result is
held in memory. Hashing needs `node:crypto`, so browsers are not supported yet.
