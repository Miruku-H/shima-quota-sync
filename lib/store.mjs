import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
export const RESET_TIME_JITTER_MS = 60_000;
export const MAX_SAFE_UNIX_MS = 250_000_000_000_000;
export const MAX_CHECKPOINTS = 16;
export const MAX_TIMELINE_ENTRIES = 256;
export const MAX_SAMPLE_ENTRIES = 256;

const OPAQUE_HASH_RE = /^[a-f0-9]{16}$/;
const UNSAFE_BUCKET_RE = /[@/\\\x00-\x1f\x7f]/;

/**
 * Computes a 64-bit truncated SHA-256 hex identifier (16 lowercase hex chars)
 * from a trimmed, lowercased account identifier so no plaintext email ever touches disk.
 */
export function hashAccountId(rawIdentifier) {
  if (typeof rawIdentifier !== 'string') return '';
  const normalized = rawIdentifier.trim().toLowerCase();
  if (!normalized) return '';
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Ensures any account key written to disk is either empty or a 16-hex-char hash.
 * Defense-in-depth: if a raw email or arbitrary string is passed, it is hashed immediately.
 */
export function coerceOpaqueAccountHash(value) {
  if (typeof value !== 'string') return '';
  const normalized = value.trim().toLowerCase();
  if (!normalized) return '';
  if (OPAQUE_HASH_RE.test(normalized)) return normalized;
  return hashAccountId(normalized);
}

export function resolveDataDir({ dir, env = process.env, homeDir = os.homedir() } = {}) {
  const explicit = typeof dir === 'string' && dir.trim() ? dir.trim() : '';
  if (explicit) return path.resolve(explicit);

  const fromEnv = typeof env?.SHIMA_QUOTA_SYNC_DIR === 'string' && env.SHIMA_QUOTA_SYNC_DIR.trim()
    ? env.SHIMA_QUOTA_SYNC_DIR.trim()
    : '';
  if (fromEnv) return path.resolve(fromEnv);

  return path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'shima-quota-sync');
}

export function sanitizeDiagError(errOrMessage) {
  const raw = typeof errOrMessage === 'string'
    ? errOrMessage
    : (errOrMessage?.message || String(errOrMessage || 'unknown'));
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!cleaned) return 'unknown';
  if (
    cleaned.includes('@') ||
    cleaned.includes(':\\') ||
    /\/users\//i.test(cleaned) ||
    /\\users\\/i.test(cleaned) ||
    /csrf|token|authorization|bearer/i.test(cleaned)
  ) {
    return '(redacted)';
  }
  return cleaned.length <= 140 ? cleaned : cleaned.slice(0, 140);
}

export function parseResetTimeMs(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;

  if (typeof bucket.resetTimeMs === 'number' && Number.isFinite(bucket.resetTimeMs)) {
    const ms = Math.round(bucket.resetTimeMs);
    if (ms > 0 && ms <= MAX_SAFE_UNIX_MS) return ms;
  }

  const rt = bucket.resetTime;
  if (typeof rt === 'number' && Number.isFinite(rt)) {
    const ms = Math.round(rt);
    if (ms > 0 && ms <= MAX_SAFE_UNIX_MS) return ms;
  } else if (typeof rt === 'string' && rt.trim()) {
    const parsed = Date.parse(rt.trim());
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_SAFE_UNIX_MS) {
      return Math.round(parsed);
    }
  } else if (rt && typeof rt === 'object') {
    const secs = Number(rt.seconds);
    const nanos = Number(rt.nanos || 0);
    if (Number.isFinite(secs) && secs > 0) {
      const ms = Math.round(secs * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
      if (ms > 0 && ms <= MAX_SAFE_UNIX_MS) return ms;
    }
  }

  return null;
}

export function extractRawFraction(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const raw = bucket.remaining?.case === 'remainingFraction'
    ? bucket.remaining.value
    : bucket.remainingFraction;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(1, raw));
}

export function resolveWindowKind(bucket) {
  const win = String(bucket?.window || '').trim().toLowerCase();
  if (win === 'weekly' || win === '7d' || win === 'week') return 'weekly';
  if (win === '5h' || win === 'fivehour' || win === '5-hour') return '5h';

  const id = String(bucket?.bucketId || '').trim().toLowerCase();
  if (id.includes('weekly') || id.includes('7d')) return 'weekly';
  return '5h';
}

export function classifyGroupPoolKey(group) {
  const displayName = String(group?.displayName || '').trim();
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  const bucketIds = buckets.map((b) => String(b?.bucketId || '').toLowerCase()).join(' ');
  const combined = `${displayName.toLowerCase()} ${bucketIds}`;

  if (/\bargon\b/i.test(combined) || bucketIds.includes('argon')) return 'argon';
  if (
    /\bclaude\b/i.test(combined) ||
    /\bgpt\b/i.test(combined) ||
    /(?:^|[^a-z0-9])3p(?:$|[^a-z0-9])/i.test(combined)
  ) {
    return '3p';
  }
  if (/\bgemini\b/i.test(combined) || bucketIds.includes('gemini')) return 'gemini';

  const slug = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'other';
}

function sanitizeBucketId(rawId, fallbackPool, windowKind) {
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    if (trimmed && !UNSAFE_BUCKET_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return `${fallbackPool}-${windowKind}`;
}

/**
 * Normalizes upstream RetrieveUserQuotaSummary groups into Shima-ready bucket records.
 * - Preserves 100% full pools (fraction === 1.0), keeping resetTimeMs or null when untouched.
 * - Handles disabled: true weekly-exhaustion gating (effective fraction 0 + weekly resetTimeMs).
 */
export function normalizeGroupsToBuckets(groups) {
  if (!Array.isArray(groups)) return [];

  const byBucketId = new Map();

  for (const group of groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.buckets)) continue;
    const fallbackPool = classifyGroupPoolKey(group);

    let siblingWeekly = null;
    let siblingWeeklyFraction = null;
    let siblingWeeklyResetMs = null;

    for (const bucket of group.buckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      if (resolveWindowKind(bucket) === 'weekly') {
        siblingWeekly = bucket;
        siblingWeeklyFraction = extractRawFraction(bucket);
        siblingWeeklyResetMs = parseResetTimeMs(bucket);
        break;
      }
    }

    for (const bucket of group.buckets) {
      if (!bucket || typeof bucket !== 'object') continue;

      const windowKind = resolveWindowKind(bucket);
      const bucketId = sanitizeBucketId(bucket.bucketId, fallbackPool, windowKind);
      const rawFraction = extractRawFraction(bucket);
      const rawResetMs = parseResetTimeMs(bucket);
      const disabled = Boolean(bucket.disabled);

      if (rawFraction === null && !disabled) continue;

      let fraction;
      let resetTimeMs;
      let disabledReason = null;

      if (disabled) {
        const desc = String(bucket.description || '').toLowerCase();
        const weeklyZero = siblingWeekly !== null && siblingWeeklyFraction !== null && siblingWeeklyFraction <= 0;
        disabledReason = (weeklyZero || desc.includes('weekly limit')) ? 'weekly_exhausted' : 'disabled';
        fraction = 0;
        resetTimeMs = (disabledReason === 'weekly_exhausted' && siblingWeeklyResetMs !== null)
          ? siblingWeeklyResetMs
          : (rawResetMs ?? siblingWeeklyResetMs ?? null);
      } else {
        fraction = rawFraction;
        if (fraction >= 1 && (rawResetMs === null || bucket.description === '')) {
          resetTimeMs = null;
        } else {
          resetTimeMs = rawResetMs;
        }
      }

      byBucketId.set(bucketId, {
        bucketId,
        windowKind,
        fraction,
        resetTimeMs,
        disabled,
        disabledReason,
      });
    }
  }

  return [...byBucketId.values()];
}

function sanitizeSampleEntry(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;

  let accountPart = '';
  let bucketPart = raw.id.trim();
  const sep = raw.id.indexOf('::');
  if (sep >= 0) {
    accountPart = coerceOpaqueAccountHash(raw.id.slice(0, sep));
    bucketPart = raw.id.slice(sep + 2).trim();
  }
  if (!bucketPart || UNSAFE_BUCKET_RE.test(bucketPart)) return null;

  const id = accountPart ? `${accountPart}::${bucketPart}` : bucketPart;

  let resetTimeMs = null;
  if (typeof raw.resetTimeMs === 'number' && Number.isFinite(raw.resetTimeMs) && raw.resetTimeMs > 0 && raw.resetTimeMs <= MAX_SAFE_UNIX_MS) {
    resetTimeMs = Math.round(raw.resetTimeMs);
  }

  const lastAt = typeof raw.lastAt === 'number' && Number.isFinite(raw.lastAt) && raw.lastAt >= 0 && raw.lastAt <= MAX_SAFE_UNIX_MS
    ? Math.round(raw.lastAt)
    : 0;

  let fraction = null;
  if (typeof raw.fraction === 'number' && Number.isFinite(raw.fraction) && raw.fraction >= 0 && raw.fraction <= 1) {
    fraction = raw.fraction;
  }

  const checkpoints = [];
  if (Array.isArray(raw.checkpoints)) {
    for (const cp of raw.checkpoints) {
      if (!cp || typeof cp !== 'object') continue;
      if (typeof cp.fraction !== 'number' || !Number.isFinite(cp.fraction) || cp.fraction < 0 || cp.fraction > 1) continue;
      const atMs = typeof cp.atMs === 'number' && Number.isFinite(cp.atMs) && cp.atMs >= 0 && cp.atMs <= MAX_SAFE_UNIX_MS
        ? Math.round(cp.atMs)
        : 0;
      const observedTokens = typeof cp.observedTokens === 'number' && Number.isFinite(cp.observedTokens) && cp.observedTokens >= 0
        ? Math.round(cp.observedTokens)
        : 0;
      const observedRequests = typeof cp.observedRequests === 'number' && Number.isFinite(cp.observedRequests) && cp.observedRequests >= 0
        ? Math.round(cp.observedRequests)
        : 0;
      checkpoints.push({ atMs, fraction: cp.fraction, observedTokens, observedRequests });
    }
  }

  if (fraction === null) {
    if (checkpoints.length > 0) {
      fraction = checkpoints[checkpoints.length - 1].fraction;
    } else {
      return null;
    }
  }

  const cleaned = {
    id,
    resetTimeMs,
    active: raw.active !== false,
    lastAt,
    fraction,
    checkpoints: checkpoints.slice(-MAX_CHECKPOINTS),
  };

  if (raw.disabled === true) {
    cleaned.disabled = true;
    if (typeof raw.disabledReason === 'string' && raw.disabledReason) {
      cleaned.disabledReason = raw.disabledReason;
    }
  }

  return cleaned;
}

function sameResetCycle(aResetMs, bResetMs) {
  if (aResetMs === null && bResetMs === null) return true;
  if (typeof aResetMs === 'number' && typeof bResetMs === 'number') {
    return Math.abs(aResetMs - bResetMs) <= RESET_TIME_JITTER_MS;
  }
  return false;
}

function isEntryNewer(candidate, existing) {
  const candLast = candidate.lastAt || 0;
  const existLast = existing.lastAt || 0;
  if (candLast !== existLast) return candLast > existLast;

  const candReset = candidate.resetTimeMs ?? 0;
  const existReset = existing.resetTimeMs ?? 0;
  if (candReset !== existReset) return candReset > existReset;

  return Boolean(candidate.active) && !existing.active;
}

/**
 * Merges incoming normalized buckets into existing quota-samples.json history.
 * - Keys every entry by "<acctHash>::<bucketId>" (or "<bucketId>" if unscoped).
 * - Preserves other accounts' history across manual account switches.
 * - Prunes stale >7d old cycles ONLY when replaced by a newer cycle for the same key.
 */
export function mergeQuotaSamples(existingSamples, normalizedBuckets, accountHash, nowMs = Date.now()) {
  const safeNow = Number.isFinite(nowMs) && nowMs > 0 ? Math.round(nowMs) : Date.now();
  const safeAccountHash = coerceOpaqueAccountHash(accountHash);

  const history = [];
  if (Array.isArray(existingSamples)) {
    for (const item of existingSamples) {
      const cleaned = sanitizeSampleEntry(item);
      if (cleaned) history.push(cleaned);
    }
  }

  for (const bucket of normalizedBuckets) {
    if (!bucket || typeof bucket.bucketId !== 'string' || !bucket.bucketId) continue;
    const entryId = safeAccountHash ? `${safeAccountHash}::${bucket.bucketId}` : bucket.bucketId;

    const matchIdx = history.findIndex(
      (entry) => entry.id === entryId && entry.active && sameResetCycle(entry.resetTimeMs, bucket.resetTimeMs)
    );

    const nextCheckpoint = {
      atMs: safeNow,
      fraction: bucket.fraction,
      observedTokens: 0,
      observedRequests: 0,
    };

    if (matchIdx >= 0) {
      const existing = history[matchIdx];
      const checkpoints = existing.checkpoints.slice();
      const tail = checkpoints[checkpoints.length - 1];
      if (tail && Math.abs(tail.fraction - bucket.fraction) <= 1e-9) {
        checkpoints[checkpoints.length - 1] = {
          ...tail,
          atMs: safeNow,
          fraction: bucket.fraction,
        };
      } else {
        checkpoints.push(nextCheckpoint);
      }

      const updated = {
        id: entryId,
        resetTimeMs: bucket.resetTimeMs,
        active: true,
        lastAt: safeNow,
        fraction: bucket.fraction,
        checkpoints: checkpoints.slice(-MAX_CHECKPOINTS),
      };
      if (bucket.disabled) {
        updated.disabled = true;
        if (bucket.disabledReason) updated.disabledReason = bucket.disabledReason;
      }
      history[matchIdx] = updated;
    } else {
      for (let i = 0; i < history.length; i++) {
        if (history[i].id === entryId && history[i].active) {
          history[i] = { ...history[i], active: false };
        }
      }

      const created = {
        id: entryId,
        resetTimeMs: bucket.resetTimeMs,
        active: true,
        lastAt: safeNow,
        fraction: bucket.fraction,
        checkpoints: [nextCheckpoint],
      };
      if (bucket.disabled) {
        created.disabled = true;
        if (bucket.disabledReason) created.disabledReason = bucket.disabledReason;
      }
      history.push(created);
    }
  }

  // Group by id and prune superseded >7d cycles ONLY when a newer entry for the same id exists.
  const newestIndexById = new Map();
  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    const prevIdx = newestIndexById.get(entry.id);
    if (prevIdx === undefined || isEntryNewer(entry, history[prevIdx])) {
      newestIndexById.set(entry.id, i);
    }
  }

  const cutoffMs = safeNow - SEVEN_DAYS_MS;
  const kept = [];
  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    const isLatestForId = newestIndexById.get(entry.id) === i;
    if (isLatestForId) {
      kept.push(entry);
      continue;
    }
    const refTs = Math.max(entry.lastAt || 0, entry.resetTimeMs ?? 0);
    if (refTs >= cutoffMs) {
      kept.push(entry);
    }
  }

  if (kept.length <= MAX_SAMPLE_ENTRIES) {
    return kept;
  }

  // Defensively cap total entries while guaranteeing the latest entry per id is always kept.
  const latestSet = new Set();
  const latestMap = new Map();
  for (const entry of kept) {
    const prev = latestMap.get(entry.id);
    if (!prev || isEntryNewer(entry, prev)) latestMap.set(entry.id, entry);
  }
  for (const entry of latestMap.values()) latestSet.add(entry);

  const primary = kept.filter((e) => latestSet.has(e));
  const secondary = kept
    .filter((e) => !latestSet.has(e))
    .slice(-Math.max(0, MAX_SAMPLE_ENTRIES - primary.length));

  return [...secondary, ...primary].slice(-MAX_SAMPLE_ENTRIES);
}

/**
 * Merges active account switch into account-timeline.json.
 * Note: uses the legacy `"email"` property name expected by Shima's AgyQuotaParser,
 * populated exclusively with the 16-hex-char truncated SHA-256 hash (never plaintext email).
 */
export function mergeAccountTimeline(existingTimeline, accountHash, nowMs = Date.now()) {
  const safeNow = Number.isFinite(nowMs) && nowMs >= 0 ? Math.round(nowMs) : Date.now();
  const safeAccountHash = coerceOpaqueAccountHash(accountHash);

  const parsed = [];
  if (Array.isArray(existingTimeline)) {
    for (const item of existingTimeline) {
      if (!item || typeof item !== 'object') continue;
      const hash = coerceOpaqueAccountHash(item.email);
      const sinceMs = Number(item.sinceMs);
      if (hash && Number.isFinite(sinceMs) && sinceMs >= 0 && sinceMs <= MAX_SAFE_UNIX_MS) {
        parsed.push({ email: hash, sinceMs: Math.round(sinceMs) });
      }
    }
  }

  parsed.sort((a, b) => a.sinceMs - b.sinceMs);

  const collapsed = [];
  for (const entry of parsed) {
    if (!collapsed.length || collapsed[collapsed.length - 1].email !== entry.email) {
      collapsed.push(entry);
    }
  }

  if (safeAccountHash) {
    if (!collapsed.length) {
      collapsed.push({ email: safeAccountHash, sinceMs: safeNow });
    } else if (collapsed[collapsed.length - 1].email !== safeAccountHash) {
      const last = collapsed[collapsed.length - 1];
      const sinceMs = safeNow > last.sinceMs ? safeNow : last.sinceMs + 1;
      collapsed.push({ email: safeAccountHash, sinceMs });
    }
  }

  return collapsed.slice(-MAX_TIMELINE_ENTRIES);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback spin for runtimes without SharedArrayBuffer
    }
  }
}

/**
 * Atomically writes JSON to disk via temp file + fsync + rename.
 * Cleans up temp files on failure and retries briefly on transient Windows file locks.
 */
export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const content = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

  try {
    const fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = err?.code;
        if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < 3) {
          sleepSync(25 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

export function writeSyncStatus(dataDir, statusObj) {
  const statusPath = path.join(dataDir, 'sync-status.json');
  const safeStatus = {
    schemaVersion: 1,
    updatedAtMs: Number.isFinite(statusObj?.updatedAtMs) ? Math.round(statusObj.updatedAtMs) : Date.now(),
    ok: Boolean(statusObj?.ok),
    transport: typeof statusObj?.transport === 'string' ? statusObj.transport : 'none',
    accountHashPrefix: typeof statusObj?.accountHash === 'string' && statusObj.accountHash
      ? coerceOpaqueAccountHash(statusObj.accountHash).slice(0, 8)
      : '',
    bucketCount: Number.isFinite(statusObj?.bucketCount) ? Math.max(0, Math.round(statusObj.bucketCount)) : 0,
    consecutiveFailures: Number.isFinite(statusObj?.consecutiveFailures)
      ? Math.max(0, Math.round(statusObj.consecutiveFailures))
      : 0,
    lastError: statusObj?.lastError ? sanitizeDiagError(statusObj.lastError) : null,
  };
  atomicWriteJson(statusPath, safeStatus);
  return safeStatus;
}

/**
 * Normalizes a quota probe result and atomically persists quota-samples.json,
 * account-timeline.json, and sync-status.json into dataDir.
 */
export function writeQuotaSnapshot({
  dataDir,
  groups,
  accountHash = '',
  nowMs = Date.now(),
  transport = 'unknown',
}) {
  const safeDir = path.resolve(dataDir);
  const safeNow = Number.isFinite(nowMs) && nowMs > 0 ? Math.round(nowMs) : Date.now();
  const safeAccountHash = coerceOpaqueAccountHash(accountHash);
  const normalizedBuckets = normalizeGroupsToBuckets(groups);

  const samplesPath = path.join(safeDir, 'quota-samples.json');
  const timelinePath = path.join(safeDir, 'account-timeline.json');

  const existingSamples = readJsonSafe(samplesPath, []);
  const mergedSamples = mergeQuotaSamples(existingSamples, normalizedBuckets, safeAccountHash, safeNow);
  atomicWriteJson(samplesPath, mergedSamples);

  const existingTimeline = readJsonSafe(timelinePath, []);
  const mergedTimeline = mergeAccountTimeline(existingTimeline, safeAccountHash, safeNow);
  if (mergedTimeline.length > 0 || fs.existsSync(timelinePath)) {
    atomicWriteJson(timelinePath, mergedTimeline);
  }

  const status = writeSyncStatus(safeDir, {
    updatedAtMs: safeNow,
    ok: true,
    transport,
    accountHash: safeAccountHash,
    bucketCount: normalizedBuckets.length,
    consecutiveFailures: 0,
    lastError: null,
  });

  return {
    dataDir: safeDir,
    samplesPath,
    timelinePath,
    accountHash: safeAccountHash,
    buckets: normalizedBuckets,
    sampleCount: mergedSamples.length,
    timelineCount: mergedTimeline.length,
    status,
  };
}

export function readStatusSummary(dataDir) {
  const safeDir = path.resolve(dataDir);
  const samplesPath = path.join(safeDir, 'quota-samples.json');
  const timelinePath = path.join(safeDir, 'account-timeline.json');
  const statusPath = path.join(safeDir, 'sync-status.json');

  const samples = readJsonSafe(samplesPath, []);
  const timeline = readJsonSafe(timelinePath, []);
  const status = readJsonSafe(statusPath, null);

  const safeSamples = Array.isArray(samples) ? samples.map(sanitizeSampleEntry).filter(Boolean) : [];
  const accountHashes = new Set();
  for (const s of safeSamples) {
    const sep = s.id.indexOf('::');
    if (sep >= 0) accountHashes.add(s.id.slice(0, sep));
  }

  const activeTimelineHash = Array.isArray(timeline) && timeline.length > 0
    ? coerceOpaqueAccountHash(timeline[timeline.length - 1]?.email)
    : '';

  const activeSamples = activeTimelineHash
    ? safeSamples.filter((s) => s.active && s.id.startsWith(`${activeTimelineHash}::`))
    : safeSamples.filter((s) => s.active);

  return {
    dataDir: safeDir,
    files: {
      quotaSamples: fs.existsSync(samplesPath),
      accountTimeline: fs.existsSync(timelinePath),
      syncStatus: fs.existsSync(statusPath),
    },
    status,
    totalSamples: safeSamples.length,
    knownAccounts: accountHashes.size,
    activeAccountPrefix: activeTimelineHash ? activeTimelineHash.slice(0, 8) : '',
    activeBuckets: activeSamples.map((s) => ({
      bucketId: s.id.includes('::') ? s.id.slice(s.id.indexOf('::') + 2) : s.id,
      fraction: s.fraction,
      resetTimeMs: s.resetTimeMs,
      lastAt: s.lastAt,
      ...(s.disabled ? { disabled: true, disabledReason: s.disabledReason } : {}),
    })),
  };
}
