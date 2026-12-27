import {
  isClientAbortError,
  isHedgeAbortError,
  isHostConnectionError,
  isRateLimitSignal,
  isStreamTruncatedError,
  isTimeoutErrorText,
  isTransportError,
} from '../lib/error-classify.js';

export type CircuitState = 'closed' | 'open' | 'half-open';

/**
 * Escalating cooldown schedule per consecutive failure:
 *   1st failure  -> 60s
 *   2nd failure  -> 5m
 *   3rd+ failure -> 15m
 */
export const FAILFAST_COOLDOWN_TIERS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
] as const;

export const FAILFAST_MAX_ATTEMPTS = 5;
export const FAILFAST_MIN_COOLDOWN_MS = 15_000;

export interface CircuitEntry {
  consecutiveFailures: number;
  cooldownUntil: number;
  trialInFlight: boolean;
  lastFailureReason: string;
}

export interface CircuitSnapshot {
  key: string;
  state: CircuitState;
  consecutiveFailures: number;
  cooldownUntil: number;
  trialInFlight: boolean;
  lastFailureReason: string;
}

const circuits = new Map<string, CircuitEntry>();

/** Canonical key for a provider+model circuit breaker entry. */
export function failfastKey(provider: string, modelId: string): string {
  return `${provider}:${modelId}`;
}

/**
 * Multiplier applied to the base escalating cooldown using a model's live
 * decay-weighted success rate [0, 1] (0.5 = neutral prior):
 *   >= 0.85 -> 0.5x  (gentler cooldown for usually-strong models)
 *   >= 0.65 -> 0.75x
 *   >= 0.35 -> 1.0x  (baseline 60s -> 5m -> 15m)
 *   <  0.35 -> 1.5x  (longer cooldown for frequently-failing models)
 */
export function successRateCooldownMultiplier(successRate: number | undefined): number {
  if (successRate === undefined || !Number.isFinite(successRate)) return 1;
  const clamped = Math.min(1, Math.max(0, successRate));
  if (clamped >= 0.85) return 0.5;
  if (clamped >= 0.65) return 0.75;
  if (clamped >= 0.35) return 1;
  return 1.5;
}

/** Cooldown duration for the given 1-based consecutive failure count. */
export function cooldownMsForFailureCount(consecutiveFailures: number, successRate?: number): number {
  const idx = Math.min(Math.max(consecutiveFailures, 1), FAILFAST_COOLDOWN_TIERS_MS.length) - 1;
  const baseMs = FAILFAST_COOLDOWN_TIERS_MS[idx];
  const scaled = Math.round((baseMs * successRateCooldownMultiplier(successRate)) / 1000) * 1000;
  return Math.max(FAILFAST_MIN_COOLDOWN_MS, scaled);
}

function formatDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1000)}s`;
}

/**
 * Current circuit state for a provider:model pair.
 * Pure read (does not mutate state).
 */
export function getCircuitState(provider: string, modelId: string, now = Date.now()): CircuitState {
  const entry = circuits.get(failfastKey(provider, modelId));
  if (!entry || entry.cooldownUntil === 0) return 'closed';
  return now < entry.cooldownUntil ? 'open' : 'half-open';
}

/**
 * Pure read used during candidate routing: returns true when the model should
 * be skipped because its circuit is open OR a half-open trial is already in flight.
 */
export function isFailfastCoolingDown(provider: string, modelId: string, now = Date.now()): boolean {
  const entry = circuits.get(failfastKey(provider, modelId));
  if (!entry || entry.cooldownUntil === 0) return false;
  if (now < entry.cooldownUntil) return true;
  return entry.trialInFlight;
}

/**
 * Atomically claim the single allowed half-open trial slot when a route is
 * actually dispatched. Returns true if this call claimed a half-open trial
 * (so the caller should release it if the attempt is aborted without settling).
 */
export function claimHalfOpenTrial(provider: string, modelId: string, now = Date.now()): boolean {
  const entry = circuits.get(failfastKey(provider, modelId));
  if (!entry || entry.cooldownUntil === 0) return false;
  if (now < entry.cooldownUntil) return false;
  if (entry.trialInFlight) return false;
  entry.trialInFlight = true;
  return true;
}

/**
 * Release an unsettled half-open trial slot (e.g. client disconnect or hedge
 * abort) without changing failure count or cooldown.
 */
export function releaseHalfOpenTrial(provider: string, modelId: string): void {
  const entry = circuits.get(failfastKey(provider, modelId));
  if (entry) entry.trialInFlight = false;
}

/**
 * True when an error should immediately fail over to the next healthy model
 * and trip/escalate the per-model failfast circuit breaker.
 *
 * Covers: 429, 5xx, connection/timeout errors, empty responses, and
 * malformed/aborted streams. Client/hedge aborts are excluded.
 */
export function isFailfastFailure(err: any): boolean {
  if (!err) return false;
  if (isClientAbortError(err) || isHedgeAbortError(err)) return false;

  const status = typeof err?.status === 'number' ? err.status : 0;
  if (status === 429 || status === 408 || status >= 500) return true;
  if (isRateLimitSignal(err)) return true;
  if (isTransportError(err) || isHostConnectionError(err)) return true;
  if (isStreamTruncatedError(err)) return true;

  const msg = String(err?.message ?? '').toLowerCase();
  if (isTimeoutErrorText(msg)) return true;
  return msg.includes('empty completion')
    || msg.includes('empty response')
    || msg.includes('malformed')
    || msg.includes('invalid json')
    || msg.includes('unexpected end of json')
    || msg.includes('in-band provider error')
    || msg.includes('no first byte')
    || msg.includes('stream aborted')
    || msg.includes('stream closed');
}

/** Short human-readable failure tag for one-line failover logs. */
export function formatFailureReason(err: any): string {
  const status = typeof err?.status === 'number' ? err.status : 0;
  if (status === 429 || isRateLimitSignal(err)) return '429';
  if (status >= 500) return String(status);
  if (status === 408) return 'timeout';

  const msg = String(err?.message ?? '').toLowerCase();
  if (isTimeoutErrorText(msg) || msg.includes('no first byte')) return 'timeout';
  if (isTransportError(err) || isHostConnectionError(err)) return 'conn_error';
  if (isStreamTruncatedError(err) || msg.includes('stream aborted') || msg.includes('stream closed')) return 'stream_aborted';
  if (msg.includes('empty completion') || msg.includes('empty response')) return 'empty_response';
  if (msg.includes('malformed') || msg.includes('invalid json') || msg.includes('unexpected end of json')) return 'malformed_response';
  if (msg.includes('in-band provider error')) return 'in_band_error';
  return status > 0 ? String(status) : 'error';
}

export interface FailfastFailureResult {
  consecutiveFailures: number;
  cooldownMs: number;
  cooldownUntil: number;
  reason: string;
}

/**
 * Record an immediate model failure and escalate its cooldown.
 * Logs a concise one-line failover message.
 */
export function recordFailfastFailure(
  provider: string,
  modelId: string,
  errOrReason: unknown,
  opts?: { nextModel?: string; now?: number; silent?: boolean; successRate?: number },
): FailfastFailureResult {
  const now = opts?.now ?? Date.now();
  const key = failfastKey(provider, modelId);
  const existing = circuits.get(key);
  const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
  const cooldownMs = cooldownMsForFailureCount(consecutiveFailures, opts?.successRate);
  const cooldownUntil = now + cooldownMs;
  const reason = typeof errOrReason === 'string' ? errOrReason : formatFailureReason(errOrReason);

  circuits.set(key, {
    consecutiveFailures,
    cooldownUntil,
    trialInFlight: false,
    lastFailureReason: reason,
  });

  if (!opts?.silent) {
    const nextLabel = opts?.nextModel ?? 'next candidate';
    console.warn(`[failfast] ${modelId} failed (${reason}) -> cooldown ${formatDuration(cooldownMs)}, switching to ${nextLabel}`);
  }

  return { consecutiveFailures, cooldownMs, cooldownUntil, reason };
}

/**
 * Record a successful response for a model.
 * Resets failure count to 0 and returns it to normal rotation.
 * Logs a concise one-line recovery message if it was previously degraded.
 */
export function recordFailfastSuccess(
  provider: string,
  modelId: string,
  opts?: { silent?: boolean },
): boolean {
  const key = failfastKey(provider, modelId);
  const existing = circuits.get(key);
  if (!existing) return false;

  const hadFailures = existing.consecutiveFailures > 0 || existing.cooldownUntil > 0;
  circuits.delete(key);

  if (hadFailures && !opts?.silent) {
    console.log(`[failfast] ${modelId} recovered -> reset failures, returned to normal rotation`);
  }
  return hadFailures;
}

/** Snapshot of a single circuit entry for diagnostics or tests. */
export function getCircuitSnapshot(provider: string, modelId: string, now = Date.now()): CircuitSnapshot {
  const key = failfastKey(provider, modelId);
  const entry = circuits.get(key);
  if (!entry) {
    return {
      key,
      state: 'closed',
      consecutiveFailures: 0,
      cooldownUntil: 0,
      trialInFlight: false,
      lastFailureReason: '',
    };
  }
  return {
    key,
    state: getCircuitState(provider, modelId, now),
    consecutiveFailures: entry.consecutiveFailures,
    cooldownUntil: entry.cooldownUntil,
    trialInFlight: entry.trialInFlight,
    lastFailureReason: entry.lastFailureReason,
  };
}

/** Snapshot of all non-closed circuits. */
export function getAllCircuits(now = Date.now()): CircuitSnapshot[] {
  const out: CircuitSnapshot[] = [];
  for (const [key, entry] of circuits) {
    const state: CircuitState = entry.cooldownUntil === 0
      ? 'closed'
      : now < entry.cooldownUntil ? 'open' : 'half-open';
    out.push({
      key,
      state,
      consecutiveFailures: entry.consecutiveFailures,
      cooldownUntil: entry.cooldownUntil,
      trialInFlight: entry.trialInFlight,
      lastFailureReason: entry.lastFailureReason,
    });
  }
  return out;
}

/** Clear all failfast circuit breaker state (for tests / operator reset). */
export function resetFailfastCircuits(): void {
  circuits.clear();
}
