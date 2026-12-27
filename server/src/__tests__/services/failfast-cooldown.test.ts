import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAILFAST_COOLDOWN_TIERS_MS,
  claimHalfOpenTrial,
  cooldownMsForFailureCount,
  successRateCooldownMultiplier,
  formatFailureReason,
  getCircuitSnapshot,
  getCircuitState,
  isFailfastCoolingDown,
  isFailfastFailure,
  recordFailfastFailure,
  recordFailfastSuccess,
  releaseHalfOpenTrial,
  resetFailfastCircuits,
} from '../../services/failfast-cooldown.js';
import { newClientAbortError, newHedgeAbortError } from '../../lib/error-classify.js';

describe('failfast-cooldown state machine', () => {
  beforeEach(() => {
    resetFailfastCircuits();
    vi.restoreAllMocks();
  });

  it('starts closed and allows routing', () => {
    expect(getCircuitState('google', 'gemini-2.5-pro', 1_000)).toBe('closed');
    expect(isFailfastCoolingDown('google', 'gemini-2.5-pro', 1_000)).toBe(false);
    expect(claimHalfOpenTrial('google', 'gemini-2.5-pro', 1_000)).toBe(false);
  });

  it('escalates cooldown: 60s -> 5m -> 15m -> 15m', () => {
    expect(cooldownMsForFailureCount(1)).toBe(FAILFAST_COOLDOWN_TIERS_MS[0]); // 60s
    expect(cooldownMsForFailureCount(2)).toBe(FAILFAST_COOLDOWN_TIERS_MS[1]); // 5m
    expect(cooldownMsForFailureCount(3)).toBe(FAILFAST_COOLDOWN_TIERS_MS[2]); // 15m
    expect(cooldownMsForFailureCount(4)).toBe(FAILFAST_COOLDOWN_TIERS_MS[2]); // 15m cap
  });

  it('scales cooldown length using live success rate', () => {
    expect(successRateCooldownMultiplier(0.95)).toBe(0.5);
    expect(successRateCooldownMultiplier(0.75)).toBe(0.75);
    expect(successRateCooldownMultiplier(0.5)).toBe(1);
    expect(successRateCooldownMultiplier(0.2)).toBe(1.5);
    expect(successRateCooldownMultiplier(undefined)).toBe(1);

    // 1st failure (base 60s): strong model gets 30s, weak model gets 90s
    expect(cooldownMsForFailureCount(1, 0.95)).toBe(30_000);
    expect(cooldownMsForFailureCount(1, 0.5)).toBe(60_000);
    expect(cooldownMsForFailureCount(1, 0.2)).toBe(90_000);

    // 2nd failure (base 5m): 2.5m / 5m / 7.5m
    expect(cooldownMsForFailureCount(2, 0.9)).toBe(150_000);
    expect(cooldownMsForFailureCount(2, 0.2)).toBe(450_000);

    const t0 = 1_000_000;
    const high = recordFailfastFailure('google', 'high-sr-model', { status: 429 }, { now: t0, silent: true, successRate: 0.95 });
    expect(high.cooldownMs).toBe(30_000);
    const low = recordFailfastFailure('google', 'low-sr-model', { status: 429 }, { now: t0, silent: true, successRate: 0.1 });
    expect(low.cooldownMs).toBe(90_000);
  });

  it('transitions closed -> open -> half-open -> closed on trial success', () => {
    const t0 = 1_000_000;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    // 1st failure -> open for 60s
    const fail1 = recordFailfastFailure('google', 'gemini-2.5-pro', Object.assign(new Error('rate limit'), { status: 429 }), {
      nextModel: 'gpt-4o-mini',
      now: t0,
    });
    expect(fail1.consecutiveFailures).toBe(1);
    expect(fail1.cooldownMs).toBe(60_000);
    expect(fail1.cooldownUntil).toBe(t0 + 60_000);
    expect(getCircuitState('google', 'gemini-2.5-pro', t0)).toBe('open');
    expect(isFailfastCoolingDown('google', 'gemini-2.5-pro', t0 + 59_999)).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith('[failfast] gemini-2.5-pro failed (429) -> cooldown 1m, switching to gpt-4o-mini');

    // After 60s -> half-open, exactly ONE trial allowed through
    const tHalfOpen = t0 + 60_000;
    expect(getCircuitState('google', 'gemini-2.5-pro', tHalfOpen)).toBe('half-open');
    expect(isFailfastCoolingDown('google', 'gemini-2.5-pro', tHalfOpen)).toBe(false);
    expect(claimHalfOpenTrial('google', 'gemini-2.5-pro', tHalfOpen)).toBe(true);
    // Concurrent second request must skip while trial is in flight
    expect(isFailfastCoolingDown('google', 'gemini-2.5-pro', tHalfOpen)).toBe(true);
    expect(claimHalfOpenTrial('google', 'gemini-2.5-pro', tHalfOpen)).toBe(false);

    // Trial succeeds -> reset to closed
    expect(recordFailfastSuccess('google', 'gemini-2.5-pro')).toBe(true);
    expect(getCircuitState('google', 'gemini-2.5-pro', tHalfOpen)).toBe('closed');
    expect(isFailfastCoolingDown('google', 'gemini-2.5-pro', tHalfOpen)).toBe(false);
    expect(getCircuitSnapshot('google', 'gemini-2.5-pro', tHalfOpen).consecutiveFailures).toBe(0);
    expect(logSpy).toHaveBeenCalledWith('[failfast] gemini-2.5-pro recovered -> reset failures, returned to normal rotation');
  });

  it('re-opens and escalates cooldown on consecutive half-open failures', () => {
    const t0 = 1_000_000;

    // 1st failure: 60s
    const f1 = recordFailfastFailure('openai', 'gpt-4o', { status: 503 }, { now: t0, silent: true });
    expect(f1.cooldownMs).toBe(60_000);

    // Half-open trial fails -> 2nd consecutive failure: 5m
    const t1 = t0 + 60_000;
    expect(claimHalfOpenTrial('openai', 'gpt-4o', t1)).toBe(true);
    const f2 = recordFailfastFailure('openai', 'gpt-4o', { status: 502 }, { now: t1, silent: true });
    expect(f2.consecutiveFailures).toBe(2);
    expect(f2.cooldownMs).toBe(5 * 60_000);
    expect(getCircuitState('openai', 'gpt-4o', t1 + 60_000)).toBe('open');
    expect(isFailfastCoolingDown('openai', 'gpt-4o', t1 + 5 * 60_000 - 1)).toBe(true);

    // Half-open trial fails again -> 3rd consecutive failure: 15m
    const t2 = t1 + 5 * 60_000;
    expect(claimHalfOpenTrial('openai', 'gpt-4o', t2)).toBe(true);
    const f3 = recordFailfastFailure('openai', 'gpt-4o', new Error('stream ended unexpectedly'), { now: t2, silent: true });
    expect(f3.consecutiveFailures).toBe(3);
    expect(f3.cooldownMs).toBe(15 * 60_000);
    expect(getCircuitState('openai', 'gpt-4o', t2 + 14 * 60_000)).toBe('open');
    expect(getCircuitState('openai', 'gpt-4o', t2 + 15 * 60_000)).toBe('half-open');

    // 4th failure stays capped at 15m
    const f4 = recordFailfastFailure('openai', 'gpt-4o', { status: 429 }, { now: t2 + 15 * 60_000, silent: true });
    expect(f4.consecutiveFailures).toBe(4);
    expect(f4.cooldownMs).toBe(15 * 60_000);
  });

  it('releases unsettled half-open trial slot without escalating', () => {
    const t0 = 1_000_000;
    recordFailfastFailure('groq', 'llama-3.3-70b', { status: 500 }, { now: t0, silent: true });

    const tHalf = t0 + 60_000;
    expect(claimHalfOpenTrial('groq', 'llama-3.3-70b', tHalf)).toBe(true);
    expect(isFailfastCoolingDown('groq', 'llama-3.3-70b', tHalf)).toBe(true);

    releaseHalfOpenTrial('groq', 'llama-3.3-70b');
    expect(isFailfastCoolingDown('groq', 'llama-3.3-70b', tHalf)).toBe(false);
    expect(getCircuitSnapshot('groq', 'llama-3.3-70b', tHalf).consecutiveFailures).toBe(1);
  });

  it('isolates state per provider:model pair', () => {
    const t0 = 1_000_000;
    recordFailfastFailure('google', 'shared-model', { status: 429 }, { now: t0, silent: true });
    expect(isFailfastCoolingDown('google', 'shared-model', t0)).toBe(true);
    expect(isFailfastCoolingDown('openrouter', 'shared-model', t0)).toBe(false);
  });

  it('classifies immediate model failures accurately and excludes client/hedge aborts', () => {
    expect(isFailfastFailure({ status: 429, message: 'Too Many Requests' })).toBe(true);
    expect(isFailfastFailure({ status: 500, message: 'Internal Server Error' })).toBe(true);
    expect(isFailfastFailure({ status: 503, message: 'Service Unavailable' })).toBe(true);
    expect(isFailfastFailure({ status: 408, message: 'Request Timeout' })).toBe(true);
    expect(isFailfastFailure(new Error('fetch failed'))).toBe(true);
    expect(isFailfastFailure(new Error('ECONNRESET'))).toBe(true);
    expect(isFailfastFailure(new Error('request timeout'))).toBe(true);
    expect(isFailfastFailure(new Error('empty completion'))).toBe(true);
    expect(isFailfastFailure(new Error('empty response from provider'))).toBe(true);
    expect(isFailfastFailure(new Error('stream ended unexpectedly'))).toBe(true);
    expect(isFailfastFailure(new Error('malformed JSON response'))).toBe(true);
    expect(isFailfastFailure(new Error('stream aborted'))).toBe(true);

    expect(isFailfastFailure(newClientAbortError())).toBe(false);
    expect(isFailfastFailure(newHedgeAbortError())).toBe(false);
    expect(isFailfastFailure({ status: 400, message: 'invalid parameter' })).toBe(false);
    expect(isFailfastFailure({ status: 401, message: 'Unauthorized' })).toBe(false);

    expect(formatFailureReason({ status: 429 })).toBe('429');
    expect(formatFailureReason({ status: 503 })).toBe('503');
    expect(formatFailureReason(new Error('request timeout'))).toBe('timeout');
    expect(formatFailureReason(new Error('empty completion'))).toBe('empty_response');
    expect(formatFailureReason(new Error('stream ended unexpectedly'))).toBe('stream_aborted');
    expect(formatFailureReason(new Error('malformed SSE chunk'))).toBe('malformed_response');
  });
});
