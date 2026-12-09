import { describe, expect, it } from 'bun:test';

import { createHttpClient, createRateBudget, ProviderError } from '../src/index.ts';
import {
  checkRequest,
  checkScan,
  claimRequest,
  claimScan,
  classifyError,
  classifyStatus,
  createOriginState,
  createResponsePolicy,
  createRunBudget,
  DEFAULT_RESPONSE_POLICY,
  isSafeToRepeat,
  MAX_POLICY_TIME_MS,
  operatorBreak,
  operatorResume,
  originOf,
  parseOriginState,
  recordRecovery,
  recordResponse,
  releaseCooldown,
  repeatAdvice,
  type OriginState,
  type OriginStateStore,
  type ResponseOutcome
} from '../src/policy.ts';

const T0 = Date.parse('2030-01-01T00:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const ORIGIN = 'https://shop.example.test';
const policy = createResponsePolicy();

/** A one-process store that keeps state as JSON, the way a database would. */
function memoryStore(): OriginStateStore {
  const rows = new Map<string, string>();
  return {
    async update(origin, change) {
      const stored = rows.get(origin);
      const current = stored === undefined ? createOriginState(origin) : parseOriginState(JSON.parse(stored));
      const { state, result } = change(current);
      rows.set(origin, JSON.stringify(state));
      return result;
    }
  };
}

function after(state: OriginState, outcome: ResponseOutcome, now: number, extra: { retryAfter?: string; retryAfterMs?: number } = {}) {
  return recordResponse(policy, state, outcome, { now, ...extra });
}

describe('classification', () => {
  it('maps statuses to actionable outcomes', () => {
    const statuses = [200, 204, 304, 429, 401, 403, 451, 500, 503, 408, 425, 400, 404, 409, 302, 101, 0, 700];
    expect(statuses.map(classifyStatus)).toEqual([
      'success', 'success', 'success', 'throttled', 'access_denied', 'access_denied', 'access_denied',
      'server_error', 'server_error', 'server_error', 'server_error', 'rejected', 'rejected', 'rejected',
      'invalid_response', 'invalid_response', 'invalid_response', 'invalid_response'
    ]);
  });

  it('classifies thrown errors, and ignores those that never reached the origin', async () => {
    const error = (kind: ProviderError['kind'], extra = {}) => new ProviderError({ provider: 'Acme', kind, message: 'x', ...extra });
    expect(classifyError(error('timeout'))).toBe('timeout');
    expect(classifyError(error('timeout', { status: 504 }))).toBe('server_error');
    expect(classifyError(error('unavailable'))).toBe('network_error');
    expect(classifyError(error('invalid_response', { status: 200 }))).toBe('invalid_response');
    expect(classifyError(error('rate_limited', { status: 429 }))).toBe('throttled');
    expect(classifyError(error('forbidden'))).toBe('access_denied');
    expect(classifyError(error('aborted'))).toBeNull();
    expect(classifyError(error('invalid_input'))).toBeNull();
    expect(classifyError(new DOMException('slow', 'TimeoutError'))).toBe('timeout');
    expect(classifyError(new DOMException('stop', 'AbortError'))).toBeNull();
    expect(classifyError(new TypeError('fetch failed'))).toBe('network_error');
    expect(classifyError('something odd')).toBe('network_error');
    // An error from another installed copy of this package is recognized by shape.
    expect(classifyError({ name: 'ProviderError', kind: 'unauthorized', status: 401 })).toBe('access_denied');

    // The client's own rate budget refusing is not the origin throttling.
    const http = createHttpClient({
      provider: 'Acme',
      baseUrl: `${ORIGIN}/api`,
      fetch: async () => new Response('{}'),
      rateBudget: createRateBudget({ capacity: 1, refillPerSecond: 0.001, maxWaitMs: 1 })
    });
    await http.request({ operation: 'x' });
    const local = await http.request({ operation: 'x' }).catch((reason: unknown) => reason);
    expect(local).toMatchObject({ kind: 'rate_limited' });
    expect(classifyError(local)).toBeNull();
  });
});

describe('repeating requests', () => {
  it('separates retryable from safe to repeat; writes are never repeatable', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post', 'PROPFIND']) {
      for (const outcome of ['timeout', 'network_error', 'server_error', 'throttled'] as const) {
        expect(repeatAdvice(method, outcome)).toEqual({ retryable: true, safeToRepeat: false, repeat: false });
      }
    }
    expect(repeatAdvice('get', 'timeout')).toEqual({ retryable: true, safeToRepeat: true, repeat: true });
    expect(repeatAdvice('GET', 'access_denied')).toEqual({ retryable: false, safeToRepeat: true, repeat: false });
    expect(repeatAdvice('HEAD', 'success').repeat).toBe(false);
    expect(['GET', 'HEAD', 'OPTIONS', ' get '].every(isSafeToRepeat)).toBe(true);
  });

  it('a write that fails is sent once: nothing here or in the client retries it', async () => {
    let sent = 0;
    const http = createHttpClient({
      provider: 'Acme',
      baseUrl: `${ORIGIN}/api`,
      fetch: async () => {
        sent += 1;
        return new Response('busy', { status: 503, headers: { 'retry-after': '1' } });
      }
    });
    const store = memoryStore();
    const decision = await store.update(ORIGIN, (state) => {
      const claim = claimRequest(policy, state, { now: T0 });
      return { state: claim.state, result: claim.decision };
    });
    expect(decision.permitted).toBe(true);
    const result = await http.request({ operation: 'things.create', method: 'POST', json: { n: 1 } });
    const outcome = classifyStatus(result.status);
    const state = await store.update(ORIGIN, (fresh) => {
      const recorded = recordResponse(policy, fresh, outcome, { now: T0 + 100, retryAfterMs: result.retryAfterMs });
      return { state: recorded.state, result: recorded.state };
    });
    expect(sent).toBe(1);
    expect(repeatAdvice('POST', outcome)).toMatchObject({ retryable: true, repeat: false });
    expect(state.blockedUntil).toBe(T0 + 100 + MIN);
  });

  it('records against fresh state, so a strike stored while a request was in flight is kept', async () => {
    const store = memoryStore();
    const claim = (now: number) =>
      store.update(ORIGIN, (state) => {
        const claimed = claimRequest(createResponsePolicy({ minIntervalMs: 0 }), state, { now });
        return { state: claimed.state, result: claimed.decision.permitted };
      });
    const record = (outcome: ResponseOutcome, now: number) =>
      store.update(ORIGIN, (state) => {
        const recorded = recordResponse(policy, state, outcome, { now });
        return { state: recorded.state, result: recorded };
      });
    expect(await claim(T0)).toBe(true);
    expect(await claim(T0)).toBe(true);
    // The second request is throttled first; the first then times out.
    await record('throttled', T0 + 50);
    const late = await record('timeout', T0 + 80);
    expect(late.event).toMatchObject({ counted: false });
    expect(late.state).toMatchObject({ strikes: 1, lastOutcome: 'throttled', blockedUntil: T0 + 50 + MIN });
  });
});

describe('throttling', () => {
  it('escalates cooldowns up to the cap and then requires review', () => {
    let state = createOriginState(ORIGIN);
    const cooldowns: number[] = [];
    const reviews: boolean[] = [];
    let now = T0;
    for (let strike = 1; strike <= 4; strike += 1) {
      state = after(state, 'throttled', now).state;
      cooldowns.push(state.blockedUntil! - now);
      reviews.push(state.reviewRequired);
      expect(state.strikes).toBe(strike);
      // An operator lets the next probe through after each cooldown.
      now = state.blockedUntil!;
      if (state.reviewRequired) state = operatorResume(state, { now }).state;
    }
    expect(cooldowns).toEqual([MIN, 3 * MIN, 9 * MIN, 27 * MIN]);
    expect(reviews).toEqual([false, false, true, true]);

    const capped = createResponsePolicy({ throttle: { cooldownMs: HOUR, multiplier: 10, maxCooldownMs: 5 * HOUR, reviewAfterStrikes: 10 } });
    const two = recordResponse(capped, { ...createOriginState(ORIGIN), strikes: 1 }, 'throttled', { now: T0 }).state;
    expect(two.blockedUntil! - T0).toBe(5 * HOUR);
  });

  it('honours the longer of the policy and Retry-After, as seconds or an HTTP date', () => {
    const fresh = createOriginState(ORIGIN);
    expect(after(fresh, 'throttled', T0, { retryAfter: '30' }).state.blockedUntil).toBe(T0 + MIN);
    expect(after(fresh, 'throttled', T0, { retryAfter: '7200' }).state.blockedUntil).toBe(T0 + 2 * HOUR);
    const dated = after(fresh, 'throttled', T0, { retryAfter: 'Wed, 02 Jan 2030 00:00:00 GMT' });
    expect(dated.state.blockedUntil).toBe(Date.parse('2030-01-02T00:00:00Z'));
    expect(dated.event).toMatchObject({ type: 'throttled', retryAfterMs: 24 * HOUR, counted: true });
    expect(after(fresh, 'throttled', T0, { retryAfter: 'Tue, 01 Jan 2029 00:00:00 GMT' }).state.blockedUntil).toBe(T0 + MIN);
    expect(after(fresh, 'throttled', T0, { retryAfter: 'later' }).state.blockedUntil).toBe(T0 + MIN);
    expect(after(fresh, 'throttled', T0, { retryAfter: '60', retryAfterMs: 90 * MIN }).state.blockedUntil).toBe(T0 + 90 * MIN);
    // A Retry-After on an outcome whose reaction is `none` still holds the origin off.
    expect(after(fresh, 'rejected', T0, { retryAfter: '120' }).state.blockedUntil).toBe(T0 + 2 * MIN);
    expect(after(fresh, 'rejected', T0).state.blockedUntil).toBeNull();
  });

  it('does not count a failure that arrives during an active cooldown as another strike', () => {
    const first = after(createOriginState(ORIGIN), 'throttled', T0).state;
    const late = after(first, 'throttled', T0 + 500);
    expect(late.event).toMatchObject({ counted: false, strikes: 1 });
    expect(late.state).toMatchObject({ strikes: 1, blockedUntil: first.blockedUntil });
  });

  it('extends an active cooldown or review for a longer late Retry-After, without a strike', () => {
    const first = after(createOriginState(ORIGIN), 'throttled', T0).state;
    const longer = after(first, 'throttled', T0 + 1000, { retryAfter: '7200' });
    expect(longer.event).toMatchObject({ counted: false, retryAfterMs: 2 * HOUR, blockedUntil: T0 + 1000 + 2 * HOUR });
    expect(longer.state).toMatchObject({ strikes: 1, blockedUntil: T0 + 1000 + 2 * HOUR });
    expect(after(first, 'server_error', T0 + 1000, { retryAfter: '5' }).state.blockedUntil).toBe(first.blockedUntil);

    const denied = after(createOriginState(ORIGIN), 'access_denied', T0).state;
    const held = after(denied, 'throttled', T0 + 1000, { retryAfter: '86400' }).state;
    expect(held).toMatchObject({ strikes: 0, reviewRequired: true, blockedUntil: T0 + 1000 + 24 * HOUR });
    expect(operatorResume(held, { now: T0 + HOUR })).toMatchObject({ ok: false, refused: 'cooldown_active' });
  });

  it('keeps a huge Retry-After storable: the cooldown ends at the last valid Date', () => {
    for (const retryAfterMs of [1e300, 2 ** 53, Number.MAX_SAFE_INTEGER]) {
      const { state } = after(createOriginState(ORIGIN), 'throttled', T0, { retryAfterMs });
      expect(state.blockedUntil).toBe(MAX_POLICY_TIME_MS);
      expect(parseOriginState(JSON.parse(JSON.stringify(state)))).toEqual(state);
      expect(new Date(state.blockedUntil!).toISOString()).toBe('+275760-09-13T00:00:00.000Z');
      const late = after(after(createOriginState(ORIGIN), 'throttled', T0).state, 'throttled', T0 + 1, { retryAfterMs }).state;
      expect(parseOriginState(JSON.parse(JSON.stringify(late))).blockedUntil).toBe(MAX_POLICY_TIME_MS);
    }
    expect(after(createOriginState(ORIGIN), 'throttled', T0, { retryAfterMs: 90 * MIN + 0.3 }).state.blockedUntil).toBe(T0 + 90 * MIN + 1);
    expect(() => parseOriginState({ ...createOriginState(ORIGIN), blockedUntil: MAX_POLICY_TIME_MS + 1 })).toThrow(ProviderError);
  });
});

describe('access denial and operators', () => {
  it('pauses for review on access denial and never recovers automatically', () => {
    const { state, event } = after(createOriginState(ORIGIN), 'access_denied', T0);
    expect(state).toMatchObject({ reviewRequired: true, blockedUntil: T0 + HOUR, lastOutcome: 'access_denied' });
    expect(event).toMatchObject({ type: 'access_denied', reviewRequired: true });
    const later = T0 + 1000 * HOUR;
    expect(checkRequest(state, later)).toEqual({ permitted: false, reason: 'review_required', notBefore: null, waitMs: null });
    expect(recordRecovery(state, later)).toEqual({ state, event: null });
    expect(() => createResponsePolicy({ reactions: { access_denied: { action: 'cooldown' } } })).toThrow(ProviderError);
    expect(operatorResume(state, { now: T0 + MIN })).toMatchObject({ ok: false, refused: 'cooldown_active' });
    const resumed = operatorResume(state, { now: T0 + HOUR, note: 'terms reviewed' });
    expect(resumed).toMatchObject({ ok: true, state: { reviewRequired: false }, event: { type: 'operator_resume', note: 'terms reviewed' } });
  });

  it('releases a cooldown only on a confirmed, reasoned decision and keeps the strike history', () => {
    let state = createOriginState(ORIGIN);
    state = after(state, 'throttled', T0).state;
    state = after(state, 'throttled', state.blockedUntil!).state;
    state = claimScan(policy, { ...state, blockedUntil: null }, T0).state;
    state = { ...state, blockedUntil: T0 + 10 * MIN, nextRequestAt: T0 + 5000 };
    const now = T0 + MIN;
    const expected = { blockedUntil: state.blockedUntil, reviewRequired: false };
    expect(() => releaseCooldown(state, { now, expected, reason: '  ' })).toThrow(ProviderError);
    expect(releaseCooldown(state, { now, expected: { ...expected, blockedUntil: T0 }, reason: 'checked' })).toMatchObject({ ok: false, refused: 'state_changed' });
    const released = releaseCooldown(state, { now, expected, reason: 'checked the provider status page' });
    if (!released.ok) throw new Error('expected a release');
    expect(released.state).toEqual({ ...state, blockedUntil: null });
    expect(released.event).toMatchObject({ type: 'operator_release', strikes: 2, note: 'checked the provider status page' });
    expect(releaseCooldown(released.state, { now, expected: { blockedUntil: null, reviewRequired: false }, reason: 'again' })).toMatchObject({ ok: false, refused: 'nothing_to_release' });
    expect(operatorResume(released.state, { now })).toMatchObject({ ok: false, refused: 'nothing_to_resume' });
    // Bad runtime arguments are refused as invalid input, not a TypeError.
    for (const bad of [{ now, reason: 'x' }, { now, expected: null, reason: 'x' }, { now, expected, reason: 5 }]) {
      expect(() => releaseCooldown(state, bad as never)).toThrow(ProviderError);
    }
    for (const bad of [undefined, { now: T0, retryAfterMs: '60' }, { now: T0, retryAfter: 60 }, { now: 1.5 }]) {
      expect(() => recordResponse(policy, state, 'throttled', bad as never)).toThrow(ProviderError);
    }
    // The next throttle escalates from the kept history: third strike, review.
    const next = after(released.state, 'throttled', T0 + 2 * MIN).state;
    expect(next).toMatchObject({ strikes: 3, reviewRequired: true, blockedUntil: T0 + 2 * MIN + 9 * MIN });
  });

  it('keeps a review unless the release lifts it, and a break never shortens a cooldown', () => {
    const denied = after(createOriginState(ORIGIN), 'access_denied', T0).state;
    const expected = { blockedUntil: denied.blockedUntil, reviewRequired: true };
    const kept = releaseCooldown(denied, { now: T0, expected, reason: 'cooldown only' });
    expect(kept.state).toMatchObject({ blockedUntil: null, reviewRequired: true });
    const lifted = releaseCooldown(denied, { now: T0, expected, reason: 'access restored', liftReview: true });
    expect(lifted.state).toMatchObject({ blockedUntil: null, reviewRequired: false });

    const longer = operatorBreak(denied, { now: T0, durationMs: MIN, note: 'short break' });
    expect(longer.state.blockedUntil).toBe(T0 + HOUR);
    const paused = operatorBreak(createOriginState(ORIGIN), { now: T0, durationMs: 2 * HOUR, review: true });
    expect(paused).toMatchObject({ ok: true, state: { blockedUntil: T0 + 2 * HOUR, reviewRequired: true }, event: { type: 'operator_break' } });
  });
});

describe('pacing, scans and budgets', () => {
  it('spaces requests and decides the next permitted time at exact boundaries', () => {
    let state = createOriginState(ORIGIN);
    const first = claimRequest(policy, state, { now: T0 });
    expect(first.decision).toEqual({ permitted: true, reason: null, notBefore: T0, waitMs: 0 });
    // A concurrent caller reading the claimed state is told to wait.
    expect(claimRequest(policy, first.state, { now: T0 + 1 }).decision).toEqual({ permitted: false, reason: 'pacing', notBefore: T0 + 1000, waitMs: 999 });
    state = recordResponse(policy, first.state, 'success', { now: T0 + 400 }).state;
    expect(state.nextRequestAt).toBe(T0 + 1400);
    expect(checkRequest(state, T0 + 1399)).toMatchObject({ permitted: false, waitMs: 1 });
    expect(checkRequest(state, T0 + 1400).permitted).toBe(true);

    const cooling = after(state, 'server_error', T0 + 2000).state;
    expect(checkRequest(cooling, T0 + 2000 + MIN - 1)).toMatchObject({ permitted: false, reason: 'cooldown', notBefore: T0 + 2000 + MIN });
    expect(checkRequest(cooling, T0 + 2000 + MIN).permitted).toBe(true);
  });

  it('enforces a per-run request budget and a minimum scan interval', () => {
    const scans = createResponsePolicy({ minIntervalMs: 0, minScanIntervalMs: 24 * HOUR });
    let state = createOriginState(ORIGIN);
    let run = createRunBudget(2);
    for (let i = 0; i < 2; i += 1) {
      const claim = claimRequest(scans, state, { now: T0 + i, run });
      expect(claim.decision.permitted).toBe(true);
      state = claim.state;
      run = claim.run!;
    }
    expect(claimRequest(scans, state, { now: T0 + 5, run })).toMatchObject({ decision: { permitted: false, reason: 'run_budget' }, run: { requests: 2 } });

    const started = claimScan(scans, state, T0);
    expect(started.decision.permitted).toBe(true);
    expect(claimScan(scans, started.state, T0 + HOUR).decision).toMatchObject({ permitted: false, reason: 'scan_interval', notBefore: T0 + 24 * HOUR });
    expect(checkScan(scans, started.state, T0 + 24 * HOUR).permitted).toBe(true);
    expect(checkScan(policy, started.state, T0 + 1).permitted).toBe(true);
  });

  it('keeps origins independent', () => {
    expect(originOf('https://User:pw@Shop.Example.TEST:443/a/b?q=1#f')).toBe(ORIGIN);
    expect(() => originOf('ftp://shop.example.test')).toThrow(ProviderError);
    const shop = after(createOriginState(ORIGIN), 'throttled', T0).state;
    const media = createOriginState('https://media.example.test/img.png');
    expect(checkRequest(shop, T0 + 1).permitted).toBe(false);
    expect(checkRequest(media, T0 + 1).permitted).toBe(true);
    expect(media.origin).toBe('https://media.example.test');
  });
});

describe('recovery and serialization', () => {
  it('clears strikes only after a complete recovery outside any cooldown', () => {
    let state = after(createOriginState(ORIGIN), 'throttled', T0).state;
    state = recordResponse(policy, state, 'success', { now: state.blockedUntil! }).state;
    expect(state.strikes).toBe(1);
    expect(recordRecovery(state, T0 + 1).event).toBeNull();
    const recovered = recordRecovery(state, T0 + MIN);
    expect(recovered.state).toMatchObject({ strikes: 0, blockedUntil: null, lastOutcome: 'recovered', lastOutcomeAt: T0 + MIN });
    expect(recovered.event).toMatchObject({ type: 'recovered', strikes: 0 });
    expect(recordRecovery(recovered.state, T0 + 2 * MIN).event).toBeNull();
    expect(recordRecovery(createOriginState(ORIGIN), T0).event).toBeNull();
  });

  it('round-trips state and policy through JSON and refuses malformed state', () => {
    let state = after(createOriginState(ORIGIN), 'access_denied', T0).state;
    state = claimScan(policy, { ...state, reviewRequired: false }, T0 + HOUR).state;
    const stored = JSON.parse(JSON.stringify(state)) as unknown;
    expect(parseOriginState(stored)).toEqual(state);
    const custom = createResponsePolicy({ minIntervalMs: 10_000, reactions: { rejected: { action: 'review' } } });
    expect(createResponsePolicy(JSON.parse(JSON.stringify(custom)))).toEqual(custom);
    expect(createResponsePolicy()).toEqual(DEFAULT_RESPONSE_POLICY);

    for (const bad of [
      null,
      { ...state, version: 2 },
      { ...state, extra: 1 },
      { ...state, origin: 'https://shop.example.test/path' },
      { ...state, strikes: -1 },
      { ...state, blockedUntil: '2030-01-01' },
      { ...state, lastOutcome: 'success' }
    ]) {
      expect(() => parseOriginState(bad), JSON.stringify(bad)).toThrow(ProviderError);
    }
    const { blockedUntil: _omitted, ...missing } = state;
    expect(() => parseOriginState(missing)).toThrow(ProviderError);
    // A field inherited through the prototype is not a stored field.
    expect(() => parseOriginState(Object.assign(Object.create({ blockedUntil: null }), missing))).toThrow(ProviderError);
  });

  it('validates policy limits and refuses unknown settings', () => {
    for (const bad of [
      { minIntervalMs: -1 },
      { minIntervalMs: 1.5 },
      { minIntervalMs: 400 * 24 * HOUR },
      { throttle: { cooldownMs: 0 } },
      { throttle: { cooldownMs: 2 * HOUR, maxCooldownMs: HOUR } },
      { throttle: { multiplier: 0.5 } },
      { throttle: { reviewAfterStrikes: 0 } },
      { reactions: { timeout: { action: 'retry' } } },
      { reactions: { timeout: { action: 'cooldown', cooldownMs: 0 } } },
      { reactions: { timeout: { action: 'none', cooldownMs: 5000 } } },
      { minIntervalMS: 5 }
    ]) {
      expect(() => createResponsePolicy(bad as never), JSON.stringify(bad)).toThrow(ProviderError);
    }
    expect(Object.isFrozen(DEFAULT_RESPONSE_POLICY.reactions.timeout)).toBe(true);
    expect(createResponsePolicy({ reactions: { timeout: { action: 'none' } } }).reactions.timeout).toEqual({ action: 'none', cooldownMs: 0 });
  });
});
