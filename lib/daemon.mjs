import { probeQuota } from './probe.mjs';
import { resolveDataDir, sanitizeDiagError, writeQuotaSnapshot, writeSyncStatus } from './store.mjs';

export const DEFAULT_POLL_INTERVAL_MS = 20_000;
export const MIN_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_MAX_BACKOFF_MS = 120_000;

export function resolvePollIntervalMs({ intervalMs, env = process.env, allowFastForTests = false } = {}) {
  const floor = allowFastForTests ? 1 : MIN_POLL_INTERVAL_MS;
  const raw = intervalMs !== undefined && intervalMs !== null
    ? Number(intervalMs)
    : Number(env?.SHIMA_QUOTA_POLL_MS);

  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(floor, Math.round(raw));
  }
  return DEFAULT_POLL_INTERVAL_MS;
}

export function computeNextDelayMs(baseIntervalMs, consecutiveFailures, maxBackoffMs = DEFAULT_MAX_BACKOFF_MS) {
  const base = Math.max(1, Math.round(baseIntervalMs));
  const cap = Math.max(base, Math.round(maxBackoffMs));
  if (!consecutiveFailures || consecutiveFailures <= 0) return base;
  const factor = 2 ** Math.min(consecutiveFailures, 6);
  return Math.min(cap, base * factor);
}

/**
 * Runs a single read-only probe and persists results atomically to disk.
 */
export async function syncOnce(options = {}) {
  const dataDir = resolveDataDir({ dir: options.dir, env: options.env, homeDir: options.homeDir });
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const nowMs = nowFn();
  const probeFn = typeof options.probeFn === 'function' ? options.probeFn : probeQuota;

  try {
    const result = await probeFn({
      env: options.env,
      platform: options.platform,
      homeDir: options.homeDir,
      timeoutMs: options.timeoutMs,
      transport: options.transport,
      portFilePath: options.portFilePath,
      appStoragePath: options.appStoragePath,
      requestFn: options.requestFn,
      fetchImpl: options.fetchImpl,
      WebSocketImpl: options.WebSocketImpl,
      fsImpl: options.fsImpl,
      nowMs,
    });

    if (!result || !result.ok) {
      const reason = result?.reason || 'antigravity-unavailable';
      const failures = (options.consecutiveFailures || 0) + 1;
      if (options.writeFailureStatus !== false) {
        try {
          writeSyncStatus(dataDir, {
            updatedAtMs: nowMs,
            ok: false,
            transport: 'none',
            accountHash: '',
            bucketCount: 0,
            consecutiveFailures: failures,
            lastError: reason,
          });
        } catch {}
      }
      return { ok: false, dataDir, reason, attempts: result?.attempts || [] };
    }

    const written = writeQuotaSnapshot({
      dataDir,
      groups: result.groups,
      accountHash: result.accountHash,
      nowMs,
      transport: result.transport,
    });

    return {
      ok: true,
      transport: result.transport,
      dataDir: written.dataDir,
      accountHashPrefix: written.accountHash ? written.accountHash.slice(0, 8) : '',
      bucketCount: written.buckets.length,
      sampleCount: written.sampleCount,
      timelineCount: written.timelineCount,
    };
  } catch (err) {
    const reason = sanitizeDiagError(err);
    const failures = (options.consecutiveFailures || 0) + 1;
    if (options.writeFailureStatus !== false) {
      try {
        writeSyncStatus(dataDir, {
          updatedAtMs: nowMs,
          ok: false,
          transport: 'none',
          accountHash: '',
          bucketCount: 0,
          consecutiveFailures: failures,
          lastError: reason,
        });
      } catch {}
    }
    return { ok: false, dataDir, reason, attempts: [] };
  }
}

/**
 * Starts the low-overhead polling daemon with exponential backoff on failures.
 * Never overlaps ticks and exposes stop() for clean shutdown.
 */
export function startDaemon(options = {}) {
  const intervalMs = resolvePollIntervalMs({
    intervalMs: options.intervalMs,
    env: options.env,
    allowFastForTests: Boolean(options.allowFastForTests),
  });
  const maxBackoffMs = Number.isFinite(options.maxBackoffMs) && options.maxBackoffMs >= intervalMs
    ? Math.round(options.maxBackoffMs)
    : Math.max(intervalMs, DEFAULT_MAX_BACKOFF_MS);
  const onTick = typeof options.onTick === 'function' ? options.onTick : null;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let stopped = false;
  let timer = null;
  let inFlight = false;
  let consecutiveFailures = 0;
  let standbyLogged = false;

  const scheduleNext = (delayMs) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delayMs);
    if (options.unrefTimer) timer.unref?.();
  };

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const res = await syncOnce({
        ...options,
        consecutiveFailures,
      });

      if (res.ok) {
        if (standbyLogged) {
          log(`Resumed quota sync via ${res.transport} (${res.bucketCount} buckets).`);
          standbyLogged = false;
        }
        consecutiveFailures = 0;
      } else {
        consecutiveFailures += 1;
        if (!standbyLogged) {
          log(`Antigravity quota probe standby (${res.reason}); backing off.`);
          standbyLogged = true;
        }
      }

      const nextDelayMs = computeNextDelayMs(intervalMs, consecutiveFailures, maxBackoffMs);
      onTick?.({ ...res, consecutiveFailures, nextDelayMs });
      scheduleNext(nextDelayMs);
    } finally {
      inFlight = false;
    }
  };

  const initialDelayMs = Number.isFinite(options.initialDelayMs) && options.initialDelayMs >= 0
    ? Math.round(options.initialDelayMs)
    : 0;
  scheduleNext(initialDelayMs);

  return {
    intervalMs,
    maxBackoffMs,
    getState() {
      return { stopped, inFlight, consecutiveFailures };
    },
    stop() {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
