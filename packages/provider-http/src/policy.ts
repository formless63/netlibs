/**
 * Request pacing and response policy for clients that must stay polite to an
 * origin: classify what came back, cool down after throttling or failures,
 * stop for an operator after access denial, and decide when the next request
 * is allowed.
 *
 * Everything here is a pure function over plain, JSON-serializable state. The
 * caller passes the clock (`now`, epoch milliseconds), stores the state, holds
 * whatever lock makes an update atomic, and schedules any later attempt.
 * Nothing here sleeps, sets timers or repeats a request.
 */
import { parseRetryAfter, PROVIDER_ERROR_KINDS, ProviderError, type ProviderErrorKind } from './errors.ts';

// ---------------------------------------------------------------------------
// Classification

/** What a response, or the lack of one, says about the origin. */
export const RESPONSE_OUTCOMES = [
  /** 2xx, or 304 Not Modified. */
  'success',
  /** 429: the origin is limiting requests. */
  'throttled',
  /** 401, 403 or 451: the origin refuses access. Never recovered from automatically. */
  'access_denied',
  /** 5xx, 408 or 425: a temporary failure on the origin's side. */
  'server_error',
  /** No answer within the deadline. */
  'timeout',
  /** The origin could not be reached. */
  'network_error',
  /** Another 4xx: this request was refused, which says little about the origin. */
  'rejected',
  /** 1xx, an unexpected 3xx, or a body that could not be used. */
  'invalid_response'
] as const;

export type ResponseOutcome = (typeof RESPONSE_OUTCOMES)[number];
export type FailureOutcome = Exclude<ResponseOutcome, 'success'>;

export function classifyStatus(status: number): ResponseOutcome {
  if (!Number.isInteger(status) || status < 100 || status > 599) return 'invalid_response';
  if ((status >= 200 && status < 300) || status === 304) return 'success';
  if (status === 429) return 'throttled';
  if (status === 401 || status === 403 || status === 451) return 'access_denied';
  if (status === 408 || status === 425 || status >= 500) return 'server_error';
  if (status >= 400) return 'rejected';
  return 'invalid_response';
}

interface ProviderErrorShape {
  kind: ProviderErrorKind;
  status: number | null;
  detail?: Readonly<Record<string, unknown>>;
}

/** Checked by shape, so an error from another installed copy of this package still counts. */
function isProviderErrorShape(value: unknown): value is ProviderErrorShape {
  if (value instanceof ProviderError) return true;
  if (typeof value !== 'object' || value === null) return false;
  const { kind, status } = value as { kind?: unknown; status?: unknown };
  return (
    typeof kind === 'string' &&
    (PROVIDER_ERROR_KINDS as readonly string[]).includes(kind) &&
    (status === null || typeof status === 'number')
  );
}

/**
 * Classifies a thrown error. Returns null when no request reached the origin
 * or the caller stopped it (`invalid_input`, `aborted`, the local rate
 * budget, an `AbortError`), since that says nothing about the origin. Any
 * other error that is not a `ProviderError` (a bare `fetch` failure, an
 * unknown throw) is treated as `network_error`.
 */
export function classifyError(error: unknown): FailureOutcome | null {
  if (isProviderErrorShape(error)) {
    const { kind, status } = error;
    if (kind === 'invalid_input' || kind === 'aborted') return null;
    if (kind === 'invalid_response') return 'invalid_response';
    if (typeof status === 'number') {
      const outcome = classifyStatus(status);
      return outcome === 'success' ? 'invalid_response' : outcome;
    }
    if (kind === 'rate_limited') return error.detail?.['source'] === 'local_rate_budget' ? null : 'throttled';
    if (kind === 'timeout') return 'timeout';
    if (kind === 'unavailable') return 'network_error';
    if (kind === 'unauthorized' || kind === 'forbidden') return 'access_denied';
    return 'rejected';
  }
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'TimeoutError') return 'timeout';
  if (name === 'AbortError') return null;
  return 'network_error';
}

// ---------------------------------------------------------------------------
// Repeating a request

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const RETRYABLE: ReadonlySet<ResponseOutcome> = new Set(['throttled', 'server_error', 'timeout', 'network_error']);

/**
 * Whether sending the same request again cannot change anything on the
 * origin. Only GET, HEAD and OPTIONS qualify. Every write (POST, PUT, PATCH,
 * DELETE and anything unknown) is unsafe: a write that timed out may have
 * happened.
 */
export function isSafeToRepeat(method: string): boolean {
  return SAFE_METHODS.has(method.trim().toUpperCase());
}

export interface RepeatAdvice {
  /** The same request might succeed later. */
  retryable: boolean;
  /** Sending it again cannot change anything on the origin. */
  safeToRepeat: boolean;
  /**
   * Both: the caller may schedule another attempt, once `checkRequest`
   * permits it. Nothing here waits or sends it.
   */
  repeat: boolean;
}

export function repeatAdvice(method: string, outcome: ResponseOutcome): RepeatAdvice {
  const retryable = RETRYABLE.has(outcome);
  const safeToRepeat = isSafeToRepeat(method);
  return { retryable, safeToRepeat, repeat: retryable && safeToRepeat };
}

// ---------------------------------------------------------------------------
// Policy

export const REACTION_ACTIONS = [
  /** Record the outcome and carry on. */
  'none',
  /** Block the origin for `cooldownMs`. */
  'cooldown',
  /** Block for `cooldownMs` and stop until an operator resumes or releases. */
  'review'
] as const;

export type ReactionAction = (typeof REACTION_ACTIONS)[number];
export type ReactedOutcome = Exclude<FailureOutcome, 'throttled'>;

export interface Reaction {
  action: ReactionAction;
  cooldownMs: number;
}

export interface ThrottlePolicy {
  /** Cooldown after the first 429. */
  cooldownMs: number;
  /** Each further strike multiplies the cooldown by this. */
  multiplier: number;
  /** Escalation stops here. A longer Retry-After is still honoured. */
  maxCooldownMs: number;
  /** At this many strikes, the origin also waits for an operator. */
  reviewAfterStrikes: number;
}

export interface ResponsePolicy {
  /**
   * Least time between the starts of two requests to an origin; recording a
   * response restarts it from then. It spaces starts only: a request still in
   * flight after this long does not stop the next claim. To allow one request
   * at a time, hold your own per-origin lock around claim, send and record.
   */
  minIntervalMs: number;
  /** Least time between the starts of two scans of an origin. 0 turns it off. */
  minScanIntervalMs: number;
  throttle: ThrottlePolicy;
  /** `access_denied` is always `review`. */
  reactions: Record<ReactedOutcome, Reaction>;
}

export interface ResponsePolicyInput {
  minIntervalMs?: number;
  minScanIntervalMs?: number;
  throttle?: Partial<ThrottlePolicy>;
  reactions?: Partial<Record<ReactedOutcome, Partial<Reaction>>>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Longest configurable duration: 366 days. A longer Retry-After is still honoured. */
export const MAX_POLICY_DURATION_MS = 366 * 24 * HOUR;

const REACTED: readonly ReactedOutcome[] = [
  'access_denied',
  'server_error',
  'timeout',
  'network_error',
  'rejected',
  'invalid_response'
];

function freeze(policy: ResponsePolicy): ResponsePolicy {
  for (const reaction of Object.values(policy.reactions)) Object.freeze(reaction);
  Object.freeze(policy.reactions);
  Object.freeze(policy.throttle);
  return Object.freeze(policy);
}

export const DEFAULT_RESPONSE_POLICY: ResponsePolicy = freeze({
  minIntervalMs: 1000,
  minScanIntervalMs: 0,
  throttle: { cooldownMs: MINUTE, multiplier: 3, maxCooldownMs: HOUR, reviewAfterStrikes: 3 },
  reactions: {
    access_denied: { action: 'review', cooldownMs: HOUR },
    server_error: { action: 'cooldown', cooldownMs: MINUTE },
    timeout: { action: 'cooldown', cooldownMs: MINUTE },
    network_error: { action: 'cooldown', cooldownMs: MINUTE },
    rejected: { action: 'none', cooldownMs: 0 },
    invalid_response: { action: 'review', cooldownMs: HOUR }
  }
});

function invalid(message: string): never {
  throw new ProviderError({ provider: 'policy', kind: 'invalid_input', message });
}

function plainObject(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(`${label} must be an object`);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) invalid(`${label} has an unknown field ${JSON.stringify(key).slice(0, 60)}`);
  }
  return record;
}

function duration(value: unknown, label: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > MAX_POLICY_DURATION_MS) {
    invalid(`the response policy ${label} must be a whole number of milliseconds from ${min} to ${MAX_POLICY_DURATION_MS}`);
  }
  return value;
}

/**
 * Fills in defaults and validates. Accepts a policy read back from storage;
 * refuses unknown fields, so a misspelt setting cannot silently fall back to a
 * default.
 */
export function createResponsePolicy(input: ResponsePolicyInput = {}): ResponsePolicy {
  const base = DEFAULT_RESPONSE_POLICY;
  const top = plainObject(input, 'the response policy', ['minIntervalMs', 'minScanIntervalMs', 'throttle', 'reactions']);
  const throttleInput = plainObject(top['throttle'] ?? {}, 'the response policy throttle', [
    'cooldownMs',
    'multiplier',
    'maxCooldownMs',
    'reviewAfterStrikes'
  ]);
  const reactionsInput = plainObject(top['reactions'] ?? {}, 'the response policy reactions', REACTED);

  const multiplier = throttleInput['multiplier'] ?? base.throttle.multiplier;
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier < 1 || multiplier > 100) {
    invalid('the response policy throttle multiplier must be from 1 to 100');
  }
  const reviewAfterStrikes = throttleInput['reviewAfterStrikes'] ?? base.throttle.reviewAfterStrikes;
  if (typeof reviewAfterStrikes !== 'number' || !Number.isInteger(reviewAfterStrikes) || reviewAfterStrikes < 1 || reviewAfterStrikes > 100) {
    invalid('the response policy throttle reviewAfterStrikes must be a whole number from 1 to 100');
  }
  const throttle: ThrottlePolicy = {
    cooldownMs: duration(throttleInput['cooldownMs'] ?? base.throttle.cooldownMs, 'throttle cooldownMs', 1),
    multiplier,
    maxCooldownMs: duration(throttleInput['maxCooldownMs'] ?? base.throttle.maxCooldownMs, 'throttle maxCooldownMs', 1),
    reviewAfterStrikes
  };
  if (throttle.maxCooldownMs < throttle.cooldownMs) {
    invalid('the response policy throttle maxCooldownMs must be at least its cooldownMs');
  }

  const reactions = {} as Record<ReactedOutcome, Reaction>;
  for (const outcome of REACTED) {
    const given = plainObject(reactionsInput[outcome] ?? {}, `the response policy reaction to ${outcome}`, ['action', 'cooldownMs']);
    const action = given['action'] ?? base.reactions[outcome].action;
    const inheritedCooldown = action === 'none' && given['action'] !== undefined ? 0 : base.reactions[outcome].cooldownMs;
    if (typeof action !== 'string' || !(REACTION_ACTIONS as readonly string[]).includes(action)) {
      invalid(`the response policy reaction to ${outcome} must be one of ${REACTION_ACTIONS.join(', ')}`);
    }
    if (outcome === 'access_denied' && action !== 'review') {
      invalid('the response policy reaction to access_denied must be review: access denial is never recovered from automatically');
    }
    const cooldownMs = duration(given['cooldownMs'] ?? inheritedCooldown, `${outcome} cooldownMs`, action === 'cooldown' ? 1 : 0);
    if (action === 'none' && cooldownMs !== 0) {
      invalid(`the response policy reaction to ${outcome} is none, so its cooldownMs must be 0`);
    }
    reactions[outcome] = { action: action as ReactionAction, cooldownMs };
  }

  return freeze({
    minIntervalMs: duration(top['minIntervalMs'] ?? base.minIntervalMs, 'minIntervalMs', 0),
    minScanIntervalMs: duration(top['minScanIntervalMs'] ?? base.minScanIntervalMs, 'minScanIntervalMs', 0),
    throttle,
    reactions
  });
}

// ---------------------------------------------------------------------------
// Origin state

export const ORIGIN_STATE_VERSION = 1;

/**
 * Everything the policy remembers about one origin. Plain JSON: store it as
 * a document or map its fields to columns. Times are epoch milliseconds.
 */
export interface OriginState {
  readonly version: typeof ORIGIN_STATE_VERSION;
  /** `scheme://host[:port]`, from `originOf`. */
  readonly origin: string;
  /** Pacing: no request starts before this. */
  readonly nextRequestAt: number | null;
  /** Cooldown: nothing is sent before this. */
  readonly blockedUntil: number | null;
  /** Stopped until an operator resumes or releases. */
  readonly reviewRequired: boolean;
  /** Throttle strikes since the last recovery. Kept through operator actions. */
  readonly strikes: number;
  readonly lastOutcome: FailureOutcome | 'recovered' | null;
  readonly lastOutcomeAt: number | null;
  /** Start of the last claimed scan. */
  readonly lastScanAt: number | null;
}

/** The origin of an http(s) URL, which keys the state. Paths, queries and credentials are dropped. */
export function originOf(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return invalid('the policy origin is not an absolute URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    invalid(`the policy origin must use http or https, not ${parsed.protocol}`);
  }
  return parsed.origin;
}

export function createOriginState(url: string): OriginState {
  return {
    version: ORIGIN_STATE_VERSION,
    origin: originOf(url),
    nextRequestAt: null,
    blockedUntil: null,
    reviewRequired: false,
    strikes: 0,
    lastOutcome: null,
    lastOutcomeAt: null,
    lastScanAt: null
  };
}

const STATE_KEYS = [
  'version',
  'origin',
  'nextRequestAt',
  'blockedUntil',
  'reviewRequired',
  'strikes',
  'lastOutcome',
  'lastOutcomeAt',
  'lastScanAt'
] as const;

/**
 * The latest time the policy stores: the last instant a `Date` can hold. A
 * longer Retry-After ends a cooldown here, so stored times always convert to
 * a valid `Date`.
 */
export const MAX_POLICY_TIME_MS = 8_640_000_000_000_000;

/** `now + ms`, never past `MAX_POLICY_TIME_MS`. */
function later(now: number, ms: number): number {
  return Math.min(MAX_POLICY_TIME_MS, now + ms);
}

function time(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_POLICY_TIME_MS) {
    invalid(`the origin state ${label} must be null or epoch milliseconds`);
  }
  return value;
}

/** Validates state read back from storage. Refuses other versions and unknown fields. */
export function parseOriginState(value: unknown): OriginState {
  const record = plainObject(value, 'the origin state', STATE_KEYS);
  for (const key of STATE_KEYS) if (!Object.hasOwn(record, key)) invalid(`the origin state is missing ${key}`);
  if (record['version'] !== ORIGIN_STATE_VERSION) invalid(`the origin state version must be ${ORIGIN_STATE_VERSION}`);
  const origin = record['origin'];
  if (typeof origin !== 'string' || originOf(origin) !== origin) invalid('the origin state origin is not a normalized origin');
  if (typeof record['reviewRequired'] !== 'boolean') invalid('the origin state reviewRequired must be a boolean');
  const strikes = record['strikes'];
  if (typeof strikes !== 'number' || !Number.isInteger(strikes) || strikes < 0) {
    invalid('the origin state strikes must be a whole number');
  }
  const lastOutcome = record['lastOutcome'];
  if (
    lastOutcome !== null &&
    lastOutcome !== 'recovered' &&
    !(RESPONSE_OUTCOMES as readonly unknown[]).includes(lastOutcome)
  ) {
    invalid('the origin state lastOutcome is not a known outcome');
  }
  if (lastOutcome === 'success') invalid('the origin state lastOutcome is not a known outcome');
  return {
    version: ORIGIN_STATE_VERSION,
    origin: origin as string,
    nextRequestAt: time(record['nextRequestAt'], 'nextRequestAt'),
    blockedUntil: time(record['blockedUntil'], 'blockedUntil'),
    reviewRequired: record['reviewRequired'] as boolean,
    strikes: strikes as number,
    lastOutcome: lastOutcome as OriginState['lastOutcome'],
    lastOutcomeAt: time(record['lastOutcomeAt'], 'lastOutcomeAt'),
    lastScanAt: time(record['lastScanAt'], 'lastScanAt')
  };
}

/**
 * How a caller shares origin state between requests, workers or processes.
 * `update` must read, change and write one origin's state atomically: in a
 * transaction holding a row or advisory lock, with compare-and-set, or behind
 * a per-origin queue in one process. `change` has no side effects and may be called again
 * if the store retries a conflicting write.
 */
export interface OriginStateStore {
  update<T>(origin: string, change: (state: OriginState) => { state: OriginState; result: T }): Promise<T>;
}

// ---------------------------------------------------------------------------
// Decisions

/** A ceiling on requests for one run (a scan, a sync, a page walk). Plain JSON. */
export interface RunBudget {
  readonly maxRequests: number;
  readonly requests: number;
}

export function createRunBudget(maxRequests: number): RunBudget {
  if (!Number.isInteger(maxRequests) || maxRequests < 1) invalid('the run budget maxRequests must be a positive whole number');
  return { maxRequests, requests: 0 };
}

export type DenialReason = 'review_required' | 'cooldown' | 'pacing' | 'scan_interval' | 'run_budget';

export type Decision =
  | { readonly permitted: true; readonly reason: null; readonly notBefore: number; readonly waitMs: 0 }
  /** Permitted at `notBefore` if nothing changes. */
  | { readonly permitted: false; readonly reason: 'cooldown' | 'pacing' | 'scan_interval'; readonly notBefore: number; readonly waitMs: number }
  /** Not permitted at any time without an operator (or a new run). */
  | { readonly permitted: false; readonly reason: 'review_required' | 'run_budget'; readonly notBefore: null; readonly waitMs: null };

function checkNow(now: number): void {
  if (typeof now !== 'number' || !Number.isInteger(now) || now < 0 || now > MAX_POLICY_TIME_MS) {
    invalid('the policy clock must be epoch milliseconds');
  }
}

function checkOptions(options: unknown, label: string): void {
  if (typeof options !== 'object' || options === null) invalid(`${label} needs an options object`);
}

function checkRun(run: RunBudget): void {
  if (
    !Number.isInteger(run.maxRequests) ||
    run.maxRequests < 1 ||
    !Number.isInteger(run.requests) ||
    run.requests < 0
  ) {
    invalid('the run budget is malformed');
  }
}

function decide(
  state: OriginState,
  now: number,
  paceAt: number | null,
  paceReason: 'pacing' | 'scan_interval',
  run: RunBudget | null
): Decision {
  checkNow(now);
  if (state.reviewRequired) return { permitted: false, reason: 'review_required', notBefore: null, waitMs: null };
  if (run !== null) {
    checkRun(run);
    if (run.requests >= run.maxRequests) return { permitted: false, reason: 'run_budget', notBefore: null, waitMs: null };
  }
  const blockedUntil = state.blockedUntil ?? 0;
  const at = Math.max(blockedUntil, paceAt ?? 0);
  if (at <= now) return { permitted: true, reason: null, notBefore: now, waitMs: 0 };
  return { permitted: false, reason: blockedUntil > now ? 'cooldown' : paceReason, notBefore: at, waitMs: at - now };
}

/**
 * Whether a request to this origin may start at `now`, and if not, when it
 * may. Read-only; use `claimRequest` to take the slot.
 */
export function checkRequest(state: OriginState, now: number, run?: RunBudget): Decision {
  return decide(state, now, state.nextRequestAt, 'pacing', run ?? null);
}

export interface ClaimRequestOptions {
  now: number;
  /** Charged one request when permitted. */
  run?: RunBudget;
}

/**
 * Takes the next request slot. When permitted, the returned state reserves the
 * pacing interval, so a concurrent caller that reads it is told to wait. When
 * refused, state and run come back unchanged. Persist the state before sending.
 */
export function claimRequest(
  policy: ResponsePolicy,
  state: OriginState,
  options: ClaimRequestOptions
): { decision: Decision; state: OriginState; run: RunBudget | null } {
  checkOptions(options, 'claimRequest');
  const run = options.run ?? null;
  const decision = decide(state, options.now, state.nextRequestAt, 'pacing', run);
  if (!decision.permitted) return { decision, state, run };
  return {
    decision,
    state: { ...state, nextRequestAt: later(options.now, policy.minIntervalMs) },
    run: run === null ? null : { ...run, requests: run.requests + 1 }
  };
}

/** Whether a scan of this origin may start at `now`. Read-only. */
export function checkScan(policy: ResponsePolicy, state: OriginState, now: number): Decision {
  const paceAt = state.lastScanAt === null || policy.minScanIntervalMs === 0 ? null : state.lastScanAt + policy.minScanIntervalMs;
  return decide(state, now, paceAt, 'scan_interval', null);
}

/** Starts a scan: when permitted, records its start so the next one waits `minScanIntervalMs`. */
export function claimScan(
  policy: ResponsePolicy,
  state: OriginState,
  now: number
): { decision: Decision; state: OriginState } {
  const decision = checkScan(policy, state, now);
  return { decision, state: decision.permitted ? { ...state, lastScanAt: now } : state };
}

// ---------------------------------------------------------------------------
// Recording what happened

export type PolicyEventType =
  | FailureOutcome
  | 'recovered'
  | 'operator_break'
  | 'operator_resume'
  | 'operator_release';

/**
 * What changed, for the caller to log or notify about. Holds the origin only:
 * no path, query, header or body.
 */
export interface PolicyEvent {
  readonly type: PolicyEventType;
  readonly origin: string;
  readonly at: number;
  /**
   * False when a failure arrived while the origin was already cooling down or
   * under review (a request that was in flight): it changed nothing and is not
   * another strike.
   */
  readonly counted: boolean;
  readonly strikes: number;
  readonly blockedUntil: number | null;
  readonly reviewRequired: boolean;
  /** The origin's Retry-After, when it gave one. */
  readonly retryAfterMs: number | null;
  /** The operator's note or reason, for operator events. */
  readonly note: string | null;
}

export interface RecordResponseOptions {
  now: number;
  /** The raw `Retry-After` header; dates are read against `now`. */
  retryAfter?: string | null;
  /**
   * An already parsed delay: `HttpResult.retryAfterMs` for a response, or
   * `ProviderError.retryAfterMs` for a thrown error. The longer of this and
   * `retryAfter` wins. A cooldown never ends past `MAX_POLICY_TIME_MS`.
   */
  retryAfterMs?: number | null;
}

function event(state: OriginState, type: PolicyEventType, at: number, extra: Partial<PolicyEvent> = {}): PolicyEvent {
  return {
    type,
    origin: state.origin,
    at,
    counted: true,
    strikes: state.strikes,
    blockedUntil: state.blockedUntil,
    reviewRequired: state.reviewRequired,
    retryAfterMs: null,
    note: null,
    ...extra
  };
}

function isBlocked(state: OriginState, now: number): boolean {
  return state.reviewRequired || (state.blockedUntil ?? 0) > now;
}

/**
 * Applies one outcome. Every outcome restarts the pacing interval from `now`.
 * A failure may start a cooldown (the longer of the policy's and the
 * origin's Retry-After), add a throttle strike, or require review. A failure
 * that arrives while the origin is already blocked is reported with
 * `counted: false` and changes nothing else. Success never clears strikes:
 * call `recordRecovery` when a whole run has succeeded.
 */
export function recordResponse(
  policy: ResponsePolicy,
  state: OriginState,
  outcome: ResponseOutcome,
  options: RecordResponseOptions
): { state: OriginState; event: PolicyEvent | null } {
  checkOptions(options, 'recordResponse');
  const { now } = options;
  checkNow(now);
  if (!(RESPONSE_OUTCOMES as readonly string[]).includes(outcome)) invalid('the response outcome is not known');
  const given = options.retryAfterMs ?? null;
  if (given !== null && (typeof given !== 'number' || !Number.isFinite(given) || given < 0)) {
    invalid('retryAfterMs must be a non-negative number');
  }
  const header = options.retryAfter ?? null;
  if (header !== null && typeof header !== 'string') invalid('retryAfter must be the header text');

  const paced: OriginState = { ...state, nextRequestAt: Math.max(state.nextRequestAt ?? 0, later(now, policy.minIntervalMs)) };
  if (outcome === 'success') return { state: paced, event: null };

  const parsed = parseRetryAfter(header, now);
  const retryAfterMs = parsed === null && given === null ? null : Math.ceil(Math.max(parsed ?? 0, given ?? 0));
  if (isBlocked(state, now)) {
    // Not another strike, but a longer Retry-After still holds the origin off.
    const extended: OriginState =
      retryAfterMs === null ? paced : { ...paced, blockedUntil: Math.max(state.blockedUntil ?? 0, later(now, retryAfterMs)) };
    return { state: extended, event: event(extended, outcome, now, { counted: false, retryAfterMs }) };
  }

  let strikes = state.strikes;
  let cooldownMs: number;
  let reviewRequired: boolean;
  if (outcome === 'throttled') {
    strikes += 1;
    const { throttle } = policy;
    cooldownMs = Math.min(throttle.maxCooldownMs, Math.ceil(throttle.cooldownMs * throttle.multiplier ** (strikes - 1)));
    reviewRequired = strikes >= throttle.reviewAfterStrikes;
  } else {
    const reaction = policy.reactions[outcome];
    cooldownMs = reaction.action === 'none' ? 0 : reaction.cooldownMs;
    reviewRequired = reaction.action === 'review';
  }
  const waitMs = Math.max(cooldownMs, retryAfterMs ?? 0);
  const next: OriginState = {
    ...paced,
    strikes,
    blockedUntil: waitMs > 0 ? later(now, waitMs) : null,
    reviewRequired,
    lastOutcome: outcome,
    lastOutcomeAt: now
  };
  return { state: next, event: event(next, outcome, now, { retryAfterMs }) };
}

/**
 * Call when a complete run has succeeded after earlier failures: clears the
 * strikes. Refused (state unchanged, no event) while the origin is cooling
 * down or under review, or when there is nothing to recover from.
 */
export function recordRecovery(state: OriginState, now: number): { state: OriginState; event: PolicyEvent | null } {
  checkNow(now);
  if (isBlocked(state, now) || state.lastOutcome === null || state.lastOutcome === 'recovered') {
    return { state, event: null };
  }
  const next: OriginState = { ...state, strikes: 0, blockedUntil: null, lastOutcome: 'recovered', lastOutcomeAt: now };
  return { state: next, event: event(next, 'recovered', now) };
}

// ---------------------------------------------------------------------------
// Operator decisions

export type OperatorRefusal = 'cooldown_active' | 'state_changed' | 'nothing_to_release' | 'nothing_to_resume';

export type OperatorResult =
  | { readonly ok: true; readonly state: OriginState; readonly event: PolicyEvent }
  | { readonly ok: false; readonly refused: OperatorRefusal; readonly state: OriginState };

function note(text: unknown, required: boolean): string | null {
  if (text !== undefined && typeof text !== 'string') invalid('an operator note or reason must be text');
  const clean = (text ?? '').trim();
  if (required && clean === '') invalid('an operator release needs a reason');
  return clean === '' ? null : clean;
}

export interface OperatorBreakOptions {
  now: number;
  /** Blocks the origin for at least this long. An existing longer cooldown is kept. */
  durationMs: number;
  /** Also stop until an operator resumes. */
  review?: boolean;
  note?: string;
}

/** An operator asks for a break or a pause. Never shortens a cooldown or lifts a review. */
export function operatorBreak(state: OriginState, options: OperatorBreakOptions): OperatorResult {
  checkOptions(options, 'operatorBreak');
  const { now } = options;
  checkNow(now);
  if (!Number.isInteger(options.durationMs) || options.durationMs < 0 || options.durationMs > MAX_POLICY_DURATION_MS) {
    invalid('an operator break duration must be a whole number of milliseconds within the policy limit');
  }
  const until = Math.max(state.blockedUntil ?? 0, later(now, options.durationMs));
  const next: OriginState = {
    ...state,
    blockedUntil: until > now ? until : state.blockedUntil,
    reviewRequired: state.reviewRequired || options.review === true
  };
  return { ok: true, state: next, event: event(next, 'operator_break', now, { note: note(options.note, false) }) };
}

/**
 * An operator resumes after review. Refused while a cooldown is still running
 * (use `releaseCooldown` to end one early) and when no review is pending.
 * Strikes are kept.
 */
export function operatorResume(state: OriginState, options: { now: number; note?: string }): OperatorResult {
  checkOptions(options, 'operatorResume');
  const { now } = options;
  checkNow(now);
  if ((state.blockedUntil ?? 0) > now) return { ok: false, refused: 'cooldown_active', state };
  if (!state.reviewRequired) return { ok: false, refused: 'nothing_to_resume', state };
  const next: OriginState = { ...state, reviewRequired: false };
  return { ok: true, state: next, event: event(next, 'operator_resume', now, { note: note(options.note, false) }) };
}

export interface ReleaseCooldownOptions {
  now: number;
  /**
   * The state the operator saw and confirmed. If it no longer matches (a new
   * failure, another operator), the release is refused.
   */
  expected: { blockedUntil: number | null; reviewRequired: boolean };
  /** Also lift a review requirement. Otherwise it stays. */
  liftReview?: boolean;
  /** Why: kept on the event for the caller's audit log. Required. */
  reason: string;
}

/**
 * Ends a cooldown early on an operator's explicit decision. Strikes, pacing,
 * scan timing and the last outcome are kept, so the next failure escalates
 * from where it left off. Sends nothing and queues nothing.
 */
export function releaseCooldown(state: OriginState, options: ReleaseCooldownOptions): OperatorResult {
  checkOptions(options, 'releaseCooldown');
  const { now, expected } = options;
  checkNow(now);
  const reason = note(options.reason, true);
  if (
    typeof expected !== 'object' ||
    expected === null ||
    typeof expected.reviewRequired !== 'boolean' ||
    (expected.blockedUntil !== null && typeof expected.blockedUntil !== 'number')
  ) {
    invalid('releaseCooldown needs the expected blockedUntil and reviewRequired the operator confirmed');
  }
  if ((state.blockedUntil ?? 0) <= now && !state.reviewRequired) return { ok: false, refused: 'nothing_to_release', state };
  if (state.blockedUntil !== expected.blockedUntil || state.reviewRequired !== expected.reviewRequired) {
    return { ok: false, refused: 'state_changed', state };
  }
  const next: OriginState = {
    ...state,
    blockedUntil: null,
    reviewRequired: state.reviewRequired && options.liftReview !== true
  };
  return { ok: true, state: next, event: event(next, 'operator_release', now, { note: reason }) };
}
