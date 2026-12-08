export { MarketResearchError, type Diagnostic, type DiagnosticPath, type DiagnosticSeverity, type MarketResearchErrorKind } from './errors.ts';
export { canonicalJson } from './canonical.ts';
export * from './schemas.ts';
export {
  assertPacket,
  createResearchBatches,
  createResearchPacket,
  deriveTaskId,
  packetIdentity,
  packetReference,
  parseResearchPacket,
  type BatchOptions,
  type PacketInput,
  type ParseOptions,
  type ParseOutcome,
  type TaskInput,
} from './packet.ts';
export {
  compareSubmissions,
  describePreview,
  previewResult,
  resultContentHash,
  type PreviewRecord,
  type PreviewStatus,
  type ResultPreview,
  type SubmissionComparison,
} from './preview.ts';
export {
  comparableDate,
  comparableFingerprint,
  createManualComparable,
  dedupeComparables,
  filterComparables,
  GROUP_DIMENSIONS,
  normalizeComparablePrice,
  summarizeComparables,
  type ComparableFilter,
  type ComparableGroup,
  type ComparableSummary,
  type DuplicateComparable,
  type ExclusionReason,
  type GroupDimension,
  type ManualComparableInput,
  type ManualComparableOutcome,
  type NormalizedPrice,
  type PriceBasis,
  type PriceComponent,
  type SummaryOptions,
  type SummaryWarning,
} from './comparables.ts';
export { PROMPT_SECTIONS, renderResearchPrompt, type PromptOptions, type PromptSection } from './prompt.ts';
export { upgradeLegacyPacket, upgradeLegacyResult, type LegacyOptions } from './legacy.ts';
export { DEFAULT_MAX_INPUT_LENGTH } from './json-input.ts';
