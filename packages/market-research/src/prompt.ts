import { RESULT_FORMAT, SCHEMA_VERSION, researchResultJsonSchema, type ResearchPacket } from './schemas.ts';

export const PROMPT_SECTIONS = [
  'role',
  'identity',
  'facts',
  'evidence',
  'comparables',
  'estimates',
  'uncertainty',
  'output',
] as const;
export type PromptSection = (typeof PROMPT_SECTIONS)[number];

export interface PromptOptions {
  /** `agent` (default) asks for JSON only and includes the JSON Schema; `person` reads as a brief. */
  audience?: 'agent' | 'person';
  /** Replace a section's text, or remove it with `null`. */
  sections?: Partial<Record<PromptSection, string | null>>;
  /** Paragraphs added after the standard sections, before the packet. */
  extra?: readonly string[];
  /** Include the result JSON Schema. Default: true for agents, false for people. */
  includeSchema?: boolean;
  /** Include the packet JSON. Default true. */
  includePacket?: boolean;
}

function defaults(packet: ResearchPacket, audience: 'agent' | 'person'): Record<PromptSection, string> {
  return {
    role:
      audience === 'agent'
        ? 'You are researching markets for the tasks in the research packet below and returning a structured research result.'
        : 'Please research the tasks in the research packet below and record your findings in the research result format.',
    identity: [
      `Answer with a document whose "format" is "${RESULT_FORMAT}" and "version" is "${SCHEMA_VERSION}".`,
      `Copy "packet" exactly: {"id": "${packet.id}", "contentHash": "${packet.contentHash}"}.`,
      'Give one record per task. Copy each task\'s "id" into "taskId" and its "subject" unchanged. Never invent, change or merge ids or references.',
      'Choose a "resultId" once. If you resend the same work, keep the same resultId and content; new work needs a new resultId.',
    ].join('\n'),
    facts: [
      'Each task\'s "knownFacts" are what the requester already knows. Do not repeat them as findings.',
      'Put what a source states in "facts", each citing at least one evidence id. Put your own conclusions in "claims", with a confidence from 0 to 1 and the evidence, facts or comparables they rest on.',
      'A fact cannot rest only on a researcher note, and a fact has no confidence: if you are inferring, it is a claim.',
    ].join('\n'),
    evidence: [
      'List every source once in the top-level "evidence" array with a unique "id", its URL or locator, and "retrievedAt" (use null only if you truly do not know).',
      'Record access limits, retention and usage restrictions when a source has them. Quote short excerpts only.',
    ].join('\n'),
    comparables: [
      'Record each market observation separately in "comparables" with its "kind":',
      '- "sold": a completed sale. If the price was not disclosed (an accepted best offer, say), set "price": null and "priceCertainty": "unknown". Never write 0 for an unknown price.',
      '- "asking": an active listing\'s asking price. Never report an asking price as sold.',
      '- "retail": a new-item retail offer.',
      '- "estimate": a third-party valuation or price guide.',
      'Prices are decimal strings such as "45.00" in the listing\'s own currency (ISO 4217, e.g. "USD"). Do not convert currencies.',
      'State "lotSize" (units the price covers), "shipping" ("unknown", "included", "free" or "charged" with an amount), condition, variant, market, and the observation and sale dates.',
      'Rate each match ("exact", "close", "similar", "weak") with reasons and differences. Keep poor matches with "included": false and an "exclusionReason" rather than dropping them.',
    ].join('\n'),
    estimates: [
      'Give price estimates in "estimates" with low, mid and/or high decimal strings, a currency, confidence and the comparables and evidence behind them.',
      'Assess "demand" and "liquidity" with a level and rationale, or "unknown". Do not merge asking and sold prices into one estimate without saying so.',
    ].join('\n'),
    uncertainty: [
      'Set each record\'s "status": "complete", "partial", "not_found" (you looked and found nothing) or "failed" (you could not research it).',
      'List open questions in "unresolved", risks in "risks", and problems with your own work in "issues". Missing information is null or omitted, never zero.',
    ].join('\n'),
    output:
      audience === 'agent'
        ? 'Return only the JSON document, with no text before or after it.'
        : 'Return the completed result document as JSON.',
  };
}

/**
 * Renders plain-text instructions for an external researcher or AI agent.
 * Pure: no model API, no network. The packet JSON follows the instructions.
 */
export function renderResearchPrompt(packet: ResearchPacket, options: PromptOptions = {}): string {
  const audience = options.audience ?? 'agent';
  const base = defaults(packet, audience);
  const parts: string[] = [];
  for (const section of PROMPT_SECTIONS) {
    const override = options.sections?.[section];
    const textValue = override === undefined ? base[section] : override;
    if (textValue !== null && textValue.trim() !== '') parts.push(textValue);
  }
  parts.push(...(options.extra ?? []));
  if (options.includeSchema ?? audience === 'agent') {
    parts.push(`Result JSON Schema:\n${JSON.stringify(researchResultJsonSchema())}`);
  }
  if (options.includePacket ?? true) parts.push(`Research packet:\n${JSON.stringify(packet, null, 2)}`);
  return parts.join('\n\n');
}
