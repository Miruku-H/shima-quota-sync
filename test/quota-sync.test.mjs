import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseCliArgs } from '../bin/shima-quota-sync.mjs';
import { computeNextDelayMs, startDaemon, syncOnce } from '../lib/daemon.mjs';
import {
  CDP_EVAL_EXPRESSION,
  getAppStoragePath,
  getDevToolsPortFilePath,
  probeQuota,
  probeViaCdp,
  probeViaLanguageServer,
  resolveLoopbackLsConfig,
} from '../lib/probe.mjs';
import {
  SEVEN_DAYS_MS,
  atomicWriteJson,
  hashAccountId,
  mergeAccountTimeline,
  mergeQuotaSamples,
  normalizeGroupsToBuckets,
  readStatusSummary,
  writeQuotaSnapshot,
} from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'shima-quota-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('normalizeGroupsToBuckets parses Gemini + Claude 5h/7d, untouched 100%, and protobuf shapes', () => {
  const nowMs = Date.UTC(2026, 11, 6, 12, 0, 0);
  const reset5hIso = '2026-12-06T17:00:00.000Z';
  const resetWeeklySecs = Math.floor(Date.UTC(2026, 11, 13, 0, 0, 0) / 1000);

  const groups = [
    {
      displayName: 'Gemini Models',
      buckets: [
        {
          bucketId: 'gemini-5h',
          window: '5h',
          remainingFraction: 0.725,
          resetTime: reset5hIso,
        },
        {
          bucketId: 'gemini-weekly',
          window: 'weekly',
          remaining: { case: 'remainingFraction', value: 1.0 },
          description: '',
          resetTime: { seconds: String(resetWeeklySecs), nanos: 0 },
        },
      ],
    },
    {
      displayName: 'Claude',
      buckets: [
        {
          bucketId: '3p-5h',
          window: '5h',
          remainingFraction: 1.0,
          // Untouched 100% with omitted resetTime
        },
        {
          bucketId: '3p-weekly',
          window: 'weekly',
          remainingFraction: 1.0,
          resetTime: { seconds: resetWeeklySecs, nanos: 500_000_000 },
          description: 'Weekly Quota Limit',
        },
      ],
    },
  ];

  const buckets = normalizeGroupsToBuckets(groups, nowMs);
  assert.equal(buckets.length, 4);

  const byId = new Map(buckets.map((b) => [b.bucketId, b]));
  assert.equal(byId.get('gemini-5h').fraction, 0.725);
  assert.equal(byId.get('gemini-5h').resetTimeMs, Date.parse(reset5hIso));

  // Untouched 100% with empty description -> fraction 1.0, resetTimeMs null
  assert.equal(byId.get('gemini-weekly').fraction, 1.0);
  assert.equal(byId.get('gemini-weekly').resetTimeMs, null);

  // Untouched 100% with omitted resetTime -> fraction 1.0, resetTimeMs null
  assert.equal(byId.get('3p-5h').fraction, 1.0);
  assert.equal(byId.get('3p-5h').resetTimeMs, null);

  // 100% pool with explicit non-empty description & protobuf resetTime -> preserves resetTimeMs
  assert.equal(byId.get('3p-weekly').fraction, 1.0);
  assert.equal(byId.get('3p-weekly').resetTimeMs, resetWeeklySecs * 1000 + 500);
});

test('normalizeGroupsToBuckets handles disabled: true weekly exhaustion without false 100%', () => {
  const weeklyResetIso = '2026-12-12T04:00:00.000Z';
  const stale5hIso = '2026-12-06T15:00:00.000Z';

  const groups = [
    {
      displayName: 'Claude',
      buckets: [
        {
          bucketId: '3p-5h',
          window: '5h',
          remainingFraction: 1.0,
          disabled: true,
          resetTime: stale5hIso,
          description: 'Paused until weekly limit resets',
        },
        {
          bucketId: '3p-weekly',
          window: 'weekly',
          remainingFraction: 0.0,
          resetTime: weeklyResetIso,
          description: 'Weekly Quota Limit',
        },
      ],
    },
  ];

  const buckets = normalizeGroupsToBuckets(groups);
  const byId = new Map(buckets.map((b) => [b.bucketId, b]));

  const fiveHour = byId.get('3p-5h');
  assert.equal(fiveHour.fraction, 0);
  assert.equal(fiveHour.disabled, true);
  assert.equal(fiveHour.disabledReason, 'weekly_exhausted');
  assert.equal(fiveHour.resetTimeMs, Date.parse(weeklyResetIso));

  const weekly = byId.get('3p-weekly');
  assert.equal(weekly.fraction, 0);
  assert.equal(weekly.resetTimeMs, Date.parse(weeklyResetIso));
});

test('writeQuotaSnapshot enforces zero plaintext email on disk and Shima AgyQuotaParser schema compatibility', () => {
  const tmpDir = makeTempDir();
  try {
    const rawEmail = 'alice.tester@example.com';
    const expectedHash = hashAccountId(rawEmail);
    assert.match(expectedHash, /^[a-f0-9]{16}$/);

    const nowMs = Date.UTC(2026, 11, 6, 12, 0, 0);
    const reset5h = nowMs + 4 * 3600 * 1000;
    const resetWeekly = nowMs + 5 * 24 * 3600 * 1000;

    // Even if a raw email is accidentally passed directly, store hashes it immediately.
    const res = writeQuotaSnapshot({
      dataDir: tmpDir,
      accountHash: rawEmail,
      nowMs,
      transport: 'ls-rpc',
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', remainingFraction: 0.85, resetTimeMs: reset5h },
            { bucketId: 'gemini-weekly', remainingFraction: 1.0 },
          ],
        },
        {
          displayName: 'Claude',
          buckets: [
            { bucketId: '3p-5h', remainingFraction: 1.0, disabled: true, resetTimeMs: reset5h },
            { bucketId: '3p-weekly', remainingFraction: 0.0, resetTimeMs: resetWeekly },
          ],
        },
      ],
    });

    assert.equal(res.accountHash, expectedHash);
    assert.equal(res.buckets.length, 4);

    // Assert zero plaintext email or '@' anywhere on disk across all output files.
    const files = fs.readdirSync(tmpDir);
    assert.equal(files.some((f) => f.includes('.tmp-')), false, 'no leftover temp files');

    for (const file of files) {
      const content = fs.readFileSync(path.join(tmpDir, file), 'utf8');
      assert.equal(content.toLowerCase().includes('alice.tester'), false, `${file} leaked username`);
      assert.equal(content.includes('@'), false, `${file} leaked '@' email character`);
    }

    const samples = JSON.parse(fs.readFileSync(path.join(tmpDir, 'quota-samples.json'), 'utf8'));
    const timeline = JSON.parse(fs.readFileSync(path.join(tmpDir, 'account-timeline.json'), 'utf8'));

    assert.ok(Array.isArray(samples));
    assert.equal(samples.length, 4);
    assert.ok(Array.isArray(timeline));
    assert.deepEqual(timeline, [{ email: expectedHash, sinceMs: nowMs }]);

    // Verify exact Shima AgyQuotaParser field contract:
    // - id: "<acctHash>::<bucketId>" matching timeline entry.email
    // - top-level fraction AND checkpoints[] entry
    for (const entry of samples) {
      assert.ok(entry.id.startsWith(`${expectedHash}::`));
      assert.equal(entry.active, true);
      assert.equal(entry.lastAt, nowMs);
      assert.equal(typeof entry.fraction, 'number');
      assert.ok(Array.isArray(entry.checkpoints) && entry.checkpoints.length === 1);
      assert.equal(entry.checkpoints[0].fraction, entry.fraction);
      assert.equal(entry.checkpoints[0].atMs, nowMs);
      assert.equal(entry.checkpoints[0].observedTokens, 0);
      assert.equal(entry.checkpoints[0].observedRequests, 0);
    }

    const byBucket = new Map(samples.map((s) => [s.id.split('::')[1], s]));
    assert.equal(byBucket.get('gemini-weekly').fraction, 1);
    assert.equal(byBucket.get('gemini-weekly').resetTimeMs, null);
    assert.equal(byBucket.get('3p-5h').fraction, 0);
    assert.equal(byBucket.get('3p-5h').resetTimeMs, resetWeekly);
    assert.equal(byBucket.get('3p-5h').disabled, true);
    assert.equal(byBucket.get('3p-5h').disabledReason, 'weekly_exhausted');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('multi-account history switches preserve inactive accounts and prune >7d cycles only when replaced', () => {
  const hashA = hashAccountId('account-a@example.com');
  const hashB = hashAccountId('account-b@example.com');

  const t0 = Date.UTC(2026, 11, 1, 10, 0, 0);
  const t1 = t0 + 10 * 24 * 60 * 60 * 1000; // +10 days (> 7d)
  const t2 = t1 + 60 * 1000;

  let samples = [];
  let timeline = [];

  // t0: Account A active
  samples = mergeQuotaSamples(
    samples,
    [{ bucketId: 'gemini-5h', fraction: 0.6, resetTimeMs: t0 + 3600_000, disabled: false, disabledReason: null }],
    hashA,
    t0
  );
  timeline = mergeAccountTimeline(timeline, hashA, t0);

  // t0: Account B also has an old cycle from 10 days ago
  samples = mergeQuotaSamples(
    samples,
    [{ bucketId: 'gemini-5h', fraction: 0.5, resetTimeMs: t0 + 3600_000, disabled: false, disabledReason: null }],
    hashB,
    t0 + 5000
  );
  timeline = mergeAccountTimeline(timeline, hashB, t0 + 5000);

  // t1 (+10 days): Account B gets a brand-new reset cycle
  const newResetB = t1 + 5 * 3600_000;
  samples = mergeQuotaSamples(
    samples,
    [{ bucketId: 'gemini-5h', fraction: 0.9, resetTimeMs: newResetB, disabled: false, disabledReason: null }],
    hashB,
    t1
  );
  timeline = mergeAccountTimeline(timeline, hashB, t1);

  // Account A's 10-day-old entry was NOT replaced -> MUST still be preserved!
  const entriesA = samples.filter((s) => s.id === `${hashA}::gemini-5h`);
  assert.equal(entriesA.length, 1);
  assert.equal(entriesA[0].fraction, 0.6);

  // Account B's 10-day-old entry WAS replaced by a newer cycle (>7d old) -> old cycle MUST be pruned!
  const entriesB = samples.filter((s) => s.id === `${hashB}::gemini-5h`);
  assert.equal(entriesB.length, 1);
  assert.equal(entriesB[0].resetTimeMs, newResetB);
  assert.equal(entriesB[0].fraction, 0.9);
  assert.equal(entriesB[0].active, true);

  // Switch back to Account A at t2 -> timeline records A -> B -> A with no consecutive duplicates
  timeline = mergeAccountTimeline(timeline, hashA, t2);
  timeline = mergeAccountTimeline(timeline, hashA, t2 + 1000); // duplicate ignored
  assert.deepEqual(timeline, [
    { email: hashA, sinceMs: t0 },
    { email: hashB, sinceMs: t0 + 5000 },
    { email: hashA, sinceMs: t2 },
  ]);

  // Verify cycle within 7d is retained when replaced (recent history kept until >7d)
  const t3 = t1 + SEVEN_DAYS_MS - 3600_000;
  samples = mergeQuotaSamples(
    samples,
    [{ bucketId: 'gemini-5h', fraction: 0.8, resetTimeMs: t3 + 5 * 3600_000, disabled: false, disabledReason: null }],
    hashB,
    t3
  );
  const recentEntriesB = samples.filter((s) => s.id === `${hashB}::gemini-5h`);
  assert.equal(recentEntriesB.length, 2);
  assert.equal(recentEntriesB.filter((e) => e.active).length, 1);
});

test('atomicWriteJson and store recover cleanly from corrupted JSON files', () => {
  const tmpDir = makeTempDir();
  try {
    const samplesPath = path.join(tmpDir, 'quota-samples.json');
    const timelinePath = path.join(tmpDir, 'account-timeline.json');
    fs.writeFileSync(samplesPath, '{truncated-json', 'utf8');
    fs.writeFileSync(timelinePath, 'not-an-array', 'utf8');

    const nowMs = Date.UTC(2026, 11, 6, 12, 30, 0);
    const written = writeQuotaSnapshot({
      dataDir: tmpDir,
      accountHash: hashAccountId('recovery@example.com'),
      nowMs,
      transport: 'cdp',
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.95, resetTimeMs: nowMs + 3600_000 }],
        },
      ],
    });

    assert.equal(written.sampleCount, 1);
    const parsed = JSON.parse(fs.readFileSync(samplesPath, 'utf8'));
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].fraction, 0.95);

    atomicWriteJson(path.join(tmpDir, 'extra.json'), { ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmpDir, 'extra.json'), 'utf8')), { ok: true });
    assert.equal(fs.readdirSync(tmpDir).some((f) => f.includes('.tmp-')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveLoopbackLsConfig allows only loopback addresses and rejects external hosts', () => {
  assert.deepEqual(
    resolveLoopbackLsConfig({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok-123' }),
    { scheme: null, hostname: '127.0.0.1', port: 5387, csrfToken: 'tok-123' }
  );
  assert.deepEqual(
    resolveLoopbackLsConfig({ ANTIGRAVITY_LS_ADDRESS: 'https://localhost:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok-123' }),
    { scheme: 'https:', hostname: 'localhost', port: 5387, csrfToken: 'tok-123' }
  );
  assert.deepEqual(
    resolveLoopbackLsConfig({ ANTIGRAVITY_LS_ADDRESS: 'http://[::1]:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok-123' }),
    { scheme: 'http:', hostname: '[::1]', port: 5387, csrfToken: 'tok-123' }
  );

  // Reject non-loopback, credentials, paths, missing tokens
  assert.equal(resolveLoopbackLsConfig({ ANTIGRAVITY_LS_ADDRESS: 'example.com:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveLoopbackLsConfig({ ANTIGRAVITY_LS_ADDRESS: '192.168.1.10:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveLoopbackLsConfig({ ANTIGRAVITY_LS_ADDRESS: '0.0.0.0:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveLoopbackLsConfig({ ANTIGRAVITY_LS_ADDRESS: 'http://u:p@127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveLoopbackLsConfig({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387/extra', ANTIGRAVITY_CSRF_TOKEN: 'tok' }), null);
  assert.equal(resolveLoopbackLsConfig({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: '' }), null);
});

test('probeViaLanguageServer supports HTTP, HTTPS self-signed fallback, and hashes GetUserStatus email', async () => {
  const calls = [];
  const mockGroups = [
    { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.8 }] },
  ];

  // Simulate HTTP returning 400 (HTTP sent to HTTPS server) -> automatic retry over https:
  const res = await probeViaLanguageServer({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321', ANTIGRAVITY_CSRF_TOKEN: 'csrf-sample' },
    requestFn: async (opts) => {
      calls.push({ protocol: opts.protocol, rpcPath: opts.rpcPath, csrf: opts.headers['x-codeium-csrf-token'] });
      if (opts.rpcPath.endsWith('RetrieveUserQuotaSummary') && opts.protocol === 'http:') {
        return { status: 400, json: null, text: 'Client sent an HTTP request to an HTTPS server.' };
      }
      if (opts.rpcPath.endsWith('RetrieveUserQuotaSummary') && opts.protocol === 'https:') {
        return { status: 200, json: { response: { groups: mockGroups } }, text: '' };
      }
      if (opts.rpcPath.endsWith('GetUserStatus')) {
        return { status: 200, json: { userStatus: { email: 'Sidecar.User@Example.com' } }, text: '' };
      }
      return { status: 404, json: null, text: '' };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.transport, 'ls-rpc');
  assert.equal(res.accountHash, hashAccountId('sidecar.user@example.com'));
  assert.equal(res.accountHash.includes('@'), false);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].protocol, 'http:');
  assert.equal(calls[1].protocol, 'https:');
  assert.equal(calls[1].csrf, 'csrf-sample');
  assert.equal(calls[2].protocol, 'https:');
});

test('probeViaLanguageServer sends forceRefresh so Antigravity 2.39+ LS cache never serves stale quota', async () => {
  const calls = [];
  const res = await probeViaLanguageServer({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321', ANTIGRAVITY_CSRF_TOKEN: 'csrf-sample' },
    requestFn: async (opts) => {
      calls.push({ rpcPath: opts.rpcPath, body: opts.body });
      if (opts.rpcPath.endsWith('RetrieveUserQuotaSummary')) {
        return { status: 200, json: { response: { groups: [] } }, text: '' };
      }
      return { status: 200, json: { userStatus: { email: 'a@example.com' } }, text: '' };
    },
  });

  assert.equal(res.ok, true);
  const quotaCall = calls.find((c) => c.rpcPath.endsWith('RetrieveUserQuotaSummary'));
  assert.deepEqual(JSON.parse(quotaCall.body), { forceRefresh: true });
  const statusCall = calls.find((c) => c.rpcPath.endsWith('GetUserStatus'));
  assert.deepEqual(JSON.parse(statusCall.body), {});
  assert.match(CDP_EVAL_EXPRESSION, /forceRefresh/);
});

test('probeViaLanguageServer falls back to cached quota when forced refresh is rejected', async () => {
  const quotaBodies = [];
  const mockGroups = [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.5 }] }];
  const res = await probeViaLanguageServer({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321', ANTIGRAVITY_CSRF_TOKEN: 'csrf-sample' },
    requestFn: async (opts) => {
      if (opts.rpcPath.endsWith('RetrieveUserQuotaSummary')) {
        quotaBodies.push(JSON.parse(opts.body));
        if (JSON.parse(opts.body).forceRefresh) return { status: 503, json: null, text: 'upstream unavailable' };
        return { status: 200, json: { response: { groups: mockGroups } }, text: '' };
      }
      return { status: 404, json: null, text: '' };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.groups.length, 1);
  assert.deepEqual(quotaBodies, [{ forceRefresh: true }, {}]);
});

test('SHIMA_QUOTA_FORCE_REFRESH=0 opts out of forced refresh', async () => {
  const quotaBodies = [];
  await probeViaLanguageServer({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321', ANTIGRAVITY_CSRF_TOKEN: 'csrf-sample', SHIMA_QUOTA_FORCE_REFRESH: '0' },
    requestFn: async (opts) => {
      if (opts.rpcPath.endsWith('RetrieveUserQuotaSummary')) quotaBodies.push(JSON.parse(opts.body));
      return { status: 200, json: { response: { groups: [] } }, text: '' };
    },
  });
  assert.deepEqual(quotaBodies, [{}]);
});

test('probeQuota falls back cleanly from LS RPC 403/404 to ephemeral CDP and closes WebSocket immediately', async () => {
  const tmpDir = makeTempDir();
  try {
    const portFile = path.join(tmpDir, 'DevToolsActivePort');
    const appStorageFile = path.join(tmpDir, 'app_storage.json');
    fs.writeFileSync(portFile, '9229\n/devtools/browser/test-id\n', 'utf8');
    fs.writeFileSync(
      appStorageFile,
      JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'fallback.user@example.com' }),
      'utf8'
    );

    let wsClosed = false;
    let wsSentPayload = null;
    const mockGroups = [
      { displayName: 'Claude', buckets: [{ bucketId: '3p-5h', remainingFraction: 0.42 }] },
    ];

    class MockWebSocket {
      constructor(url) {
        this.url = url;
        this._listeners = new Map();
        queueMicrotask(() => {
          this.onopen?.();
        });
      }
      addEventListener(event, fn) {
        this._listeners.set(event, fn);
      }
      send(raw) {
        wsSentPayload = JSON.parse(raw);
        const handler = this._listeners.get('message');
        queueMicrotask(() => {
          handler?.({
            data: JSON.stringify({
              id: wsSentPayload.id,
              result: {
                result: {
                  value: {
                    quota: { response: { groups: mockGroups } },
                    email: '', // force fallback to app_storage.json
                  },
                },
              },
            }),
          });
        });
      }
      close() {
        wsClosed = true;
      }
    }

    const res = await probeQuota({
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      portFilePath: portFile,
      appStoragePath: appStorageFile,
      requestFn: async () => ({ status: 403, json: null, text: 'Forbidden' }),
      fetchImpl: async (url) => {
        assert.equal(url, 'http://127.0.0.1:9229/json');
        return {
          ok: true,
          json: async () => [
            { type: 'page', webSocketDebuggerUrl: 'ws://192.168.1.99:9229/evil' }, // must be skipped
            { type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/devtools/page/main' },
          ],
        };
      },
      WebSocketImpl: MockWebSocket,
    });

    assert.equal(res.ok, true);
    assert.equal(res.transport, 'cdp');
    assert.equal(wsClosed, true, 'ephemeral CDP WebSocket must close immediately');
    assert.equal(wsSentPayload.method, 'Runtime.evaluate');
    assert.equal(res.groups.length, 1);
    assert.equal(res.accountHash, hashAccountId('fallback.user@example.com'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cross-platform Antigravity path helpers resolve cleanly for win32, darwin, and linux', () => {
  const winPort = getDevToolsPortFilePath({
    platform: 'win32',
    env: { APPDATA: '/mock-roaming' },
    homeDir: '/mock-home',
  });
  assert.ok(winPort.endsWith(path.join('Antigravity', 'DevToolsActivePort')));

  const macStorage = getAppStoragePath({
    platform: 'darwin',
    env: {},
    homeDir: '/Users/mock',
  });
  assert.ok(macStorage.includes(path.join('Library', 'Application Support', 'Antigravity', 'app_storage.json')));

  const linuxPort = getDevToolsPortFilePath({
    platform: 'linux',
    env: { XDG_CONFIG_HOME: '/mock-xdg' },
    homeDir: '/home/mock',
  });
  assert.ok(linuxPort.includes(path.join('Antigravity', 'DevToolsActivePort')));
});

test('probeViaCdp returns devtools-port-file-missing when Antigravity is not running', async () => {
  const tmpDir = makeTempDir();
  try {
    const res = await probeViaCdp({
      portFilePath: path.join(tmpDir, 'missing-DevToolsActivePort'),
      WebSocketImpl: class FakeWs {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'devtools-port-file-missing');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('daemon computes exponential backoff and resets immediately after recovery', async () => {
  assert.equal(computeNextDelayMs(20_000, 0, 120_000), 20_000);
  assert.equal(computeNextDelayMs(20_000, 1, 120_000), 40_000);
  assert.equal(computeNextDelayMs(20_000, 2, 120_000), 80_000);
  assert.equal(computeNextDelayMs(20_000, 3, 120_000), 120_000);
  assert.equal(computeNextDelayMs(20_000, 10, 120_000), 120_000);

  const tmpDir = makeTempDir();
  try {
    let step = 0;
    const ticks = [];

    await new Promise((resolve, reject) => {
      const daemon = startDaemon({
        dir: tmpDir,
        intervalMs: 15,
        maxBackoffMs: 60,
        allowFastForTests: true,
        probeFn: async () => {
          step++;
          if (step <= 2) return { ok: false, reason: 'devtools-port-file-missing' };
          return {
            ok: true,
            transport: 'ls-rpc',
            accountHash: hashAccountId('daemon@example.com'),
            groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 1.0 }] }],
          };
        },
        onTick: (info) => {
          ticks.push(info);
          if (ticks.length >= 3) {
            daemon.stop();
            resolve();
          }
        },
      });
      setTimeout(() => {
        daemon.stop();
        reject(new Error('Daemon backoff test timed out'));
      }, 3000).unref();
    });

    assert.equal(ticks[0].ok, false);
    assert.equal(ticks[0].consecutiveFailures, 1);
    assert.equal(ticks[0].nextDelayMs, 30);

    assert.equal(ticks[1].ok, false);
    assert.equal(ticks[1].consecutiveFailures, 2);
    assert.equal(ticks[1].nextDelayMs, 60);

    assert.equal(ticks[2].ok, true);
    assert.equal(ticks[2].consecutiveFailures, 0);
    assert.equal(ticks[2].nextDelayMs, 15);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('syncOnce writes failure status safely without leaking paths or emails', async () => {
  const tmpDir = makeTempDir();
  try {
    const res = await syncOnce({
      dir: tmpDir,
      probeFn: async () => {
        throw new Error('Failed for alice@example.com with token secret');
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, '(redacted)');

    const summary = readStatusSummary(tmpDir);
    assert.equal(summary.status.ok, false);
    assert.equal(summary.status.lastError, '(redacted)');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI --help, --version, --status, and argument parsing work cleanly', () => {
  const cliPath = path.join(REPO_ROOT, 'bin', 'shima-quota-sync.mjs');

  const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.ok(helpOut.includes('--once'));
  assert.ok(helpOut.includes('--daemon'));
  assert.ok(helpOut.includes('--status'));
  assert.ok(helpOut.includes('--dir'));
  assert.ok(helpOut.includes('--interval'));

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const verOut = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' }).trim();
  assert.equal(verOut, pkg.version);

  const parsed = parseCliArgs(['--daemon', '--dir', '/tmp/q', '--interval=15000', '--transport', 'cdp']);
  assert.equal(parsed.error, null);
  assert.equal(parsed.mode, 'daemon');
  assert.equal(parsed.dir, '/tmp/q');
  assert.equal(parsed.intervalMs, 15000);
  assert.equal(parsed.transport, 'cdp');

  assert.ok(parseCliArgs(['--unknown-flag']).error);
  assert.ok(parseCliArgs(['--transport', 'invalid']).error);

  const tmpDir = makeTempDir();
  try {
    writeQuotaSnapshot({
      dataDir: tmpDir,
      accountHash: hashAccountId('cli-user@example.com'),
      nowMs: Date.UTC(2026, 11, 6, 13, 0, 0),
      transport: 'ls-rpc',
      groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 1.0 }] }],
    });
    const statusRaw = execFileSync(process.execPath, [cliPath, '--status', '--dir', tmpDir], { encoding: 'utf8' });
    assert.equal(statusRaw.includes('cli-user'), false);
    assert.equal(statusRaw.includes('@'), false);
    const statusJson = JSON.parse(statusRaw);
    assert.equal(statusJson.knownAccounts, 1);
    assert.equal(statusJson.activeBuckets.length, 1);
    assert.equal(statusJson.activeBuckets[0].fraction, 1);
    assert.equal(statusJson.activeBuckets[0].resetTimeMs, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('plugin.json, sidecar.json, and package.json follow strict official Antigravity schema with zero npm deps', () => {
  const allowedPluginKeys = new Set([
    'name',
    'displayName',
    'version',
    'description',
    'logo',
    'suggestedPrompts',
    'author',
    'homepage',
    'repository',
    'disabled',
  ]);
  const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'shima-quota-sync');
  assert.equal(plugin.displayName, 'Shima Quota Sync');
  for (const key of Object.keys(plugin)) {
    assert.ok(allowedPluginKeys.has(key), `Unexpected plugin.json top-level key: ${key}`);
  }

  const sidecar = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'quota-sync', 'sidecar.json'), 'utf8'));
  assert.equal(sidecar.command, 'node');
  assert.deepEqual(sidecar.args, ['main.mjs']);
  assert.equal(sidecar.restart_policy, 'always');
  assert.equal(sidecar.has_web_ui, false);
  assert.equal(sidecar.ui_config, undefined);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});

test('legacy/patch-agy-powertools-quota.mjs applies fraction <= 1 + top-level fraction and restores cleanly', () => {
  const tmpDir = makeTempDir('shima-legacy-patch-');
  const scriptPath = path.join(REPO_ROOT, 'legacy', 'patch-agy-powertools-quota.mjs');
  try {
    const libDir = path.join(tmpDir, 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '2.19.16' }));
    const mockQuotaSrc = [
      'let currentIdx = -1;',
      'if (Number.isFinite(resetTimeMs) && fraction < 1) {',
      '  currentIdx = history.findIndex(s => s.id === historyId && s.resetTimeMs === resetTimeMs);',
      '}',
      'if (Number.isFinite(resetTimeMs) && fraction < 1) {',
      '  const record = {',
      '    id: historyId,',
      '    resetTimeMs,',
      '    active: true,',
      '    lastAt: now,',
      '    checkpoints: activeCheckpoints,',
      '  };',
      '}',
      '',
    ].join('\n');
    const quotaFile = path.join(libDir, 'quota.mjs');
    fs.writeFileSync(quotaFile, mockQuotaSrc, 'utf8');

    // --check before patch should exit 1
    assert.throws(() => {
      execFileSync(process.execPath, [scriptPath, '--check', '--plugin-dir', tmpDir], { encoding: 'utf8' });
    });

    // Apply patch
    const applyOut = JSON.parse(
      execFileSync(process.execPath, [scriptPath, '--plugin-dir', tmpDir], { encoding: 'utf8' })
    );
    assert.equal(applyOut.versionTested, true);
    const patchedSrc = fs.readFileSync(quotaFile, 'utf8');
    assert.equal(patchedSrc.includes('fraction < 1'), false);
    assert.ok(patchedSrc.includes('fraction <= 1'));
    assert.ok(patchedSrc.includes('lastAt: now,\n    fraction,\n    checkpoints: activeCheckpoints,'));

    // --check after patch should exit 0
    execFileSync(process.execPath, [scriptPath, '--check', '--plugin-dir', tmpDir], { encoding: 'utf8' });

    // --restore should restore exact original content and remove manifest
    execFileSync(process.execPath, [scriptPath, '--restore', '--plugin-dir', tmpDir], { encoding: 'utf8' });
    assert.equal(fs.readFileSync(quotaFile, 'utf8'), mockQuotaSrc);
    assert.equal(fs.existsSync(path.join(libDir, '.islandx-patch-manifest.json')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PowerShell scripts pass AST parse with 0 errors and uninstall.ps1 never touches agy-powertools or shortcuts', () => {
  const uninstallSrc = fs.readFileSync(path.join(REPO_ROOT, 'uninstall.ps1'), 'utf8');
  assert.equal(/agy-powertools/i.test(uninstallSrc), false, 'uninstall.ps1 must never touch agy-powertools');
  assert.equal(/remote-debugging-port/i.test(uninstallSrc), false, 'uninstall.ps1 must never strip debug port flags');
  assert.equal(/CreateShortcut/i.test(uninstallSrc), false, 'uninstall.ps1 must never touch shortcuts');

  if (process.platform !== 'win32') return;

  const psFiles = ['install.ps1', 'uninstall.ps1', 'setup-shortcut.ps1'].map((f) => path.join(REPO_ROOT, f));
  const checkCmd = [
    '$errors = @();',
    ...psFiles.map(
      (f) =>
        `$t=$null; $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${f.replace(/'/g, "''")}', [ref]$t, [ref]$e); if ($e) { $errors += $e }`
    ),
    'Write-Output $errors.Count',
  ].join(' ');

  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', checkCmd], {
    encoding: 'utf8',
  }).trim();
  assert.equal(out, '0', `Expected 0 PowerShell AST errors, got: ${out}`);
});

test('sidecars/quota-sync/main.mjs starts cleanly, writes snapshot, and stops without errors', async () => {
  const { startSidecar } = await import('../sidecars/quota-sync/main.mjs');
  const tmpDir = makeTempDir('shima-sidecar-test-');
  try {
    await new Promise((resolve, reject) => {
      const daemon = startSidecar({
        dir: tmpDir,
        intervalMs: 20,
        allowFastForTests: true,
        registerSignals: false,
        silent: true,
        probeFn: async () => ({
          ok: true,
          transport: 'ls-rpc',
          accountHash: hashAccountId('sidecar-e2e@example.com'),
          groups: [
            { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 1.0 }] },
          ],
        }),
        onTick: (info) => {
          daemon.stop();
          if (info.ok) resolve();
          else reject(new Error(`Unexpected sidecar tick failure: ${info.reason}`));
        },
      });
      setTimeout(() => {
        daemon.stop();
        reject(new Error('Sidecar test timed out'));
      }, 3000).unref();
    });

    const samples = JSON.parse(fs.readFileSync(path.join(tmpDir, 'quota-samples.json'), 'utf8'));
    assert.equal(samples.length, 1);
    assert.equal(samples[0].fraction, 1);
    assert.equal(samples[0].resetTimeMs, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('install.ps1, uninstall.ps1, and setup-shortcut.ps1 execute cleanly in isolated temp sandboxes', () => {
  if (process.platform !== 'win32') return;

  const tmpRoot = makeTempDir('shima-ps-e2e-');
  try {
    // 1. Test install.ps1 + uninstall.ps1 without touching sibling agy-powertools
    const fakePluginsRoot = path.join(tmpRoot, 'plugins');
    const siblingDir = path.join(fakePluginsRoot, 'agy-powertools');
    const installDir = path.join(fakePluginsRoot, 'shima-quota-sync');
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(siblingDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools' }), 'utf8');

    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO_ROOT, 'install.ps1'), '-InstallDir', installDir],
      { encoding: 'utf8' }
    );

    assert.equal(fs.existsSync(path.join(installDir, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(installDir, 'sidecars', 'quota-sync', 'sidecar.json')), true);
    assert.equal(fs.existsSync(path.join(installDir, 'lib', 'probe.mjs')), true);
    assert.equal(fs.existsSync(path.join(installDir, 'bin', 'shima-quota-sync.mjs')), true);
    assert.equal(fs.existsSync(path.join(installDir, 'test')), false, 'test/ must not be copied to plugin install');
    assert.equal(fs.existsSync(path.join(installDir, 'legacy')), false, 'legacy/ must not be copied to plugin install');

    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO_ROOT, 'uninstall.ps1'), '-InstallDir', installDir],
      { encoding: 'utf8' }
    );

    assert.equal(fs.existsSync(installDir), false, 'shima-quota-sync must be removed by uninstall.ps1');
    assert.equal(
      fs.existsSync(path.join(siblingDir, 'plugin.json')),
      true,
      'sibling agy-powertools directory must remain untouched'
    );

    // 2. Test setup-shortcut.ps1 (-Check -> apply -> -Check -> -Restore -> -Check) on an isolated temp .lnk
    const shortcutDir = path.join(tmpRoot, 'shortcuts');
    const stateFile = path.join(tmpRoot, 'shortcut-backup.json');
    const fakeExe = path.join(tmpRoot, 'Antigravity.exe');
    const fakeLnk = path.join(shortcutDir, 'Antigravity.lnk');
    fs.mkdirSync(shortcutDir, { recursive: true });
    fs.writeFileSync(fakeExe, '', 'utf8');

    const mkShortcutPs =
      `$ws = New-Object -ComObject WScript.Shell; ` +
      `$s = $ws.CreateShortcut('${fakeLnk.replace(/'/g, "''")}'); ` +
      `$s.TargetPath = '${fakeExe.replace(/'/g, "''")}'; ` +
      `$s.Arguments = '--existing-arg'; ` +
      `$s.Save()`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', mkShortcutPs], { encoding: 'utf8' });

    const setupScript = path.join(REPO_ROOT, 'setup-shortcut.ps1');

    // -Check before apply should exit 1 (missing flag)
    let checkExit = 0;
    try {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupScript, '-Check', '-SearchDirs', shortcutDir, '-StateFile', stateFile],
        { encoding: 'utf8' }
      );
    } catch (err) {
      checkExit = err.status;
    }
    assert.equal(checkExit, 1);

    // Apply flag
    const applyRes = JSON.parse(
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupScript, '-SearchDirs', shortcutDir, '-StateFile', stateFile],
        { encoding: 'utf8' }
      )
    );
    assert.equal(applyRes.updated, 1);
    assert.equal(fs.existsSync(stateFile), true);

    // -Check after apply should exit 0
    const checkAfter = JSON.parse(
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupScript, '-Check', '-SearchDirs', shortcutDir, '-StateFile', stateFile],
        { encoding: 'utf8' }
      )
    );
    assert.equal(checkAfter.configured, 1);
    assert.equal(checkAfter.missing, 0);

    // -Restore should restore original '--existing-arg' and remove backup file
    const restoreRes = JSON.parse(
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupScript, '-Restore', '-StateFile', stateFile],
        { encoding: 'utf8' }
      )
    );
    assert.equal(restoreRes.restored, 1);
    assert.equal(fs.existsSync(stateFile), false);

    const readArgsPs =
      `$ws = New-Object -ComObject WScript.Shell; ` +
      `$s = $ws.CreateShortcut('${fakeLnk.replace(/'/g, "''")}'); ` +
      `Write-Output $s.Arguments`;
    const restoredArgs = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', readArgsPs], {
      encoding: 'utf8',
    }).trim();
    assert.equal(restoredArgs, '--existing-arg');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
