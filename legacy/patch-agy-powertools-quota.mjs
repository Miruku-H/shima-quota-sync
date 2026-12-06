#!/usr/bin/env node
// ============================================================================
// OPTIONAL LEGACY HELPER — SUPERSEDED BY STANDALONE `shima-quota-sync` PLUGIN
// ============================================================================
// Prefer installing the standalone zero-UI `shima-quota-sync` companion plugin
// (see README.md / install.ps1), which works without modifying `agy-powertools`
// and survives plugin updates cleanly.
//
// This optional legacy helper is kept only for users who specifically prefer
// patching an existing local `agy-powertools` installation in place. It is NOT
// required by Shima and is NOT affiliated with or endorsed by `agy-powertools`.
//
// Default patches applied to `agy-powertools/lib/quota.mjs`:
//   1. Persist 100% full pools (`fraction <= 1` instead of `fraction < 1`)
//   2. Persist live top-level `fraction` in `quota-samples.json` so sub-0.5%
//      quota drops appear immediately in Shima
//
// Opt-in `--force-poll`:
//   Also enables 20s forced quota refresh in `native-ui.js` while the window
//   is visible (keeps `document.visibilityState === 'hidden'` guard intact).
//
// Hash-bound safe backups:
//   <file>.<sha256-first-8>.bak  +  <lib>/.islandx-patch-manifest.json
//   `--restore` refuses to overwrite if the current file no longer matches the
//   patched SHA-256 recorded in the manifest (prevents clobbering plugin updates).
//
// Usage:
//   node legacy/patch-agy-powertools-quota.mjs [options]
//
// Options:
//   --check                   Verify patch status without modifying files
//   --restore                 Restore files from hash-verified backups
//   --force-poll              Also apply 20s forced quota polling (visible window only)
//   --allow-untested-version  Patch even if plugin version is outside [2.19.0, 3.0.0)
//   --plugin-dir <path>       Path to `agy-powertools` plugin root (uses <path>/lib)
//   --lib-dir <path>          Path directly to `agy-powertools/lib`
//   -h, --help                Show this help message
// ============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TESTED_MIN = [2, 19, 0];
const TESTED_BELOW = [3, 0, 0];
const MANIFEST_NAME = '.islandx-patch-manifest.json';

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(
    [
      'Optional legacy helper: idempotent quota patcher for local agy-powertools.',
      'NOTE: Prefer the standalone `shima-quota-sync` plugin (install.ps1) instead.',
      '',
      'Usage:',
      '  node legacy/patch-agy-powertools-quota.mjs [--check | --restore] [--force-poll]',
      '       [--allow-untested-version] [--plugin-dir <dir> | --lib-dir <dir>]',
      '',
      'Default: persists 100% full pools (`fraction <= 1`) and live top-level `fraction`.',
      '--force-poll: additionally force a 20s quota refresh while the plugin window is visible.',
      '',
      'Env:',
      '  AGY_POWERTOOLS_DIR      Plugin root directory (expects lib/ inside)',
      '  AGY_POWERTOOLS_LIB_DIR  Direct path to plugin lib/ directory',
    ].join('\n')
  );
  process.exit(0);
}

function getArgValue(flag) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length && !argv[idx + 1].startsWith('-')) {
    return argv[idx + 1];
  }
  const prefix = flag + '=';
  const inline = argv.find((a) => a.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : null;
}

function resolvePluginLibDir() {
  const cliLibDir = getArgValue('--lib-dir');
  if (cliLibDir) return path.resolve(cliLibDir);

  const cliPluginDir = getArgValue('--plugin-dir');
  if (cliPluginDir) return path.resolve(cliPluginDir, 'lib');

  if (process.env.AGY_POWERTOOLS_LIB_DIR?.trim()) {
    return path.resolve(process.env.AGY_POWERTOOLS_LIB_DIR.trim());
  }
  if (process.env.AGY_POWERTOOLS_DIR?.trim()) {
    return path.resolve(process.env.AGY_POWERTOOLS_DIR.trim(), 'lib');
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-powertools', 'lib');
}

const checkOnly = argv.includes('--check');
const restoreOnly = argv.includes('--restore');
const forcePoll = argv.includes('--force-poll');
const allowUntested = argv.includes('--allow-untested-version');
const pluginLib = resolvePluginLibDir();
const nativeUiPath = path.join(pluginLib, 'native-ui.js');
const quotaPath = path.join(pluginLib, 'quota.mjs');
const manifestPath = path.join(pluginLib, MANIFEST_NAME);

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function writeAtomic(filePath, content) {
  const tmp = `${filePath}.islandx-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

function readManifest() {
  if (!fs.existsSync(manifestPath)) return { version: 1, files: {} };
  try {
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (m && typeof m === 'object' && m.files && typeof m.files === 'object') return m;
  } catch {}
  throw new Error(`Unreadable manifest: ${manifestPath} (fix or delete it manually)`);
}

function writeManifest(m) {
  writeAtomic(manifestPath, JSON.stringify(m, null, 2) + '\n');
}

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function detectPluginVersion() {
  const root = path.dirname(pluginLib);
  for (const name of ['package.json', 'plugin.json', 'manifest.json']) {
    const p = path.join(root, name);
    if (!fs.existsSync(p)) continue;
    try {
      const v = JSON.parse(fs.readFileSync(p, 'utf8'))?.version;
      if (typeof v === 'string' && v.trim()) return v.trim();
    } catch {}
  }
  return null;
}

if (restoreOnly) {
  const manifest = readManifest();
  const restored = [];
  for (const filePath of [nativeUiPath, quotaPath]) {
    const name = path.basename(filePath);
    const entry = manifest.files[name];
    const legacyBak = filePath + '.orig-backup';
    if (!entry) {
      restored.push({
        file: name,
        status: fs.existsSync(legacyBak) ? 'legacy-backup-unverified (not restored; inspect manually)' : 'no-backup',
      });
      continue;
    }
    const bakPath = path.join(pluginLib, entry.backupFile);
    if (!fs.existsSync(filePath) || !fs.existsSync(bakPath)) {
      restored.push({ file: name, status: 'refused: file or backup missing' });
      continue;
    }
    const cur = fs.readFileSync(filePath, 'utf8');
    const bak = fs.readFileSync(bakPath, 'utf8');
    if (sha256(bak) !== entry.originalSha256) {
      restored.push({ file: name, status: 'refused: backup hash mismatch' });
      continue;
    }
    if (sha256(cur) !== entry.patchedSha256) {
      restored.push({
        file: name,
        status: 'refused: current file is not the patched version of this backup (plugin updated?)',
      });
      continue;
    }
    writeAtomic(filePath, bak);
    fs.rmSync(bakPath, { force: true });
    delete manifest.files[name];
    restored.push({ file: name, status: 'restored' });
  }
  if (Object.keys(manifest.files).length === 0) {
    fs.rmSync(manifestPath, { force: true });
  } else {
    writeManifest(manifest);
  }
  console.log(JSON.stringify(restored, null, 2));
  process.exit(restored.some((r) => r.status.startsWith('refused')) ? 1 : 0);
}

const pluginVersion = detectPluginVersion();
const parsedVersion = parseVersion(pluginVersion);
const versionTested =
  parsedVersion !== null &&
  cmpVersion(parsedVersion, TESTED_MIN) >= 0 &&
  cmpVersion(parsedVersion, TESTED_BELOW) < 0;
if (!versionTested && !checkOnly && !allowUntested) {
  console.error(
    `agy-powertools version ${pluginVersion ?? '(unknown)'} is outside the tested range ` +
      `${TESTED_MIN.join('.')} - <${TESTED_BELOW.join('.')}. ` +
      'Re-run with --allow-untested-version to patch anyway.'
  );
  process.exit(3);
}

const manifest = checkOnly ? null : readManifest();

function patchFile(filePath, transforms) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing file: ${filePath}`);
  }
  const name = path.basename(filePath);
  const orig = fs.readFileSync(filePath, 'utf8');
  let cur = orig;
  const results = [];

  for (const t of transforms) {
    if (t.alreadyRegex.test(cur)) {
      results.push({ name: t.name, status: 'already-patched' });
      continue;
    }
    if (!t.fromRegex.test(cur)) {
      throw new Error(`[${name}] Anchor not found for: ${t.name}`);
    }
    cur = cur.replace(t.fromRegex, t.to);
    if (!t.alreadyRegex.test(cur)) {
      throw new Error(`[${name}] Post-check failed for: ${t.name}`);
    }
    results.push({ name: t.name, status: checkOnly ? 'needs-patch' : 'patched' });
  }

  if (!checkOnly && cur !== orig) {
    const origHash = sha256(orig);
    const prev = manifest.files[name];
    const chainsFromPrev = prev && prev.patchedSha256 === origHash;
    const backupFile = chainsFromPrev ? prev.backupFile : `${name}.${origHash.slice(0, 8)}.bak`;
    const bakPath = path.join(pluginLib, backupFile);
    if (!chainsFromPrev) {
      if (fs.existsSync(bakPath) && sha256(fs.readFileSync(bakPath, 'utf8')) !== origHash) {
        throw new Error(`[${name}] Existing backup ${backupFile} does not match the current original`);
      }
      if (!fs.existsSync(bakPath)) writeAtomic(bakPath, orig);
      if (prev && prev.backupFile !== backupFile) {
        fs.rmSync(path.join(pluginLib, prev.backupFile), { force: true });
      }
    }
    writeAtomic(filePath, cur);
    manifest.files[name] = {
      backupFile,
      originalSha256: chainsFromPrev ? prev.originalSha256 : origHash,
      patchedSha256: sha256(cur),
      pluginVersion,
      forcePoll: forcePoll || Boolean(chainsFromPrev && prev.forcePoll),
      patchedAt: new Date().toISOString(),
    };
  }

  return { file: name, changed: cur !== orig, results };
}

const forcePollTransforms = [
  {
    name: 'quota-poll-intervals-20s',
    alreadyRegex:
      /const ACCOUNT_POLL_MS = 20000;\r?\n\s*const ACCOUNT_FAIL_BACKOFF_MS = 10000;\r?\n\s*const TURN_FINISH_PASSIVE_MIN_GAP_MS = 5000;\r?\n\s*const MANUAL_FORCE_COOLDOWN_MS = 18000;/,
    fromRegex:
      /const ACCOUNT_POLL_MS = \d+;\r?\n(\s*)const ACCOUNT_FAIL_BACKOFF_MS = \d+;\r?\n\s*const TURN_FINISH_PASSIVE_MIN_GAP_MS = \d+;\r?\n\s*const MANUAL_FORCE_COOLDOWN_MS = \d+;/,
    to: (_m, indent) =>
      `const ACCOUNT_POLL_MS = 20000;\n${indent}const ACCOUNT_FAIL_BACKOFF_MS = 10000;\n${indent}const TURN_FINISH_PASSIVE_MIN_GAP_MS = 5000;\n${indent}const MANUAL_FORCE_COOLDOWN_MS = 18000;`,
  },
  {
    name: 'always-sync-when-enabled',
    alreadyRegex:
      /function needsBackgroundQuotaSync\(\) \{\r?\n\s*return Boolean\(options\.enabled\); \/\/ islandx-20s-sync\r?\n\s*\}/,
    fromRegex:
      /function needsBackgroundQuotaSync\(\) \{\r?\n(\s*)if \(!options\.enabled\) return false;\r?\n[\s\S]*?\r?\n\s*\}/,
    to: (_m, indent) =>
      `function needsBackgroundQuotaSync() {\n${indent}return Boolean(options.enabled); // islandx-20s-sync\n${indent.slice(0, Math.max(0, indent.length - 2))}}`,
  },
  {
    name: 'force-poll-on-20s-interval',
    alreadyRegex: /void refreshAccount\(true, \{ forceSource: 'islandx-poll' \}\)\.catch\(\(\) => \{\}\);/,
    fromRegex:
      /(\s*)else if \(needsBackgroundQuotaSync\(\) && canRetryFail &&\r?\n(\s*)nowMs - lastAccountAt >= \(turnJustFinished \? TURN_FINISH_PASSIVE_MIN_GAP_MS : ACCOUNT_POLL_MS\)\) \{\r?\n(\s*)void refreshAccount\(false\)\.catch\(\(\) => \{\}\);/,
    to: (_m, i1, i2, i3) =>
      `${i1}else if (needsBackgroundQuotaSync() && canRetryFail &&\n${i2}nowMs - lastAccountAt >= (turnJustFinished ? TURN_FINISH_PASSIVE_MIN_GAP_MS : ACCOUNT_POLL_MS)) {\n${i3}void refreshAccount(true, { forceSource: 'islandx-poll' }).catch(() => {});`,
  },
];

const summary = [];
if (forcePoll) {
  summary.push(patchFile(nativeUiPath, forcePollTransforms));
} else if (fs.existsSync(nativeUiPath) && /islandx-(20s-sync|poll)/.test(fs.readFileSync(nativeUiPath, 'utf8'))) {
  summary.push({
    file: path.basename(nativeUiPath),
    changed: false,
    results: [
      {
        name: 'forced-polling',
        status: 'present-from-earlier-patch (reinstall the plugin or use --restore to remove)',
      },
    ],
  });
}

summary.push(
  patchFile(quotaPath, [
    {
      name: 'persist-full-pools-checkpoints',
      alreadyRegex: /if \(Number\.isFinite\(resetTimeMs\) && fraction <= 1\) \{\r?\n\s*currentIdx = history\.findIndex\(/,
      fromRegex: /if \(Number\.isFinite\(resetTimeMs\) && fraction < 1\) \{(\r?\n\s*currentIdx = history\.findIndex\()/,
      to: (_m, g1) => `if (Number.isFinite(resetTimeMs) && fraction <= 1) {${g1}`,
    },
    {
      name: 'persist-full-pools-record',
      alreadyRegex: /if \(Number\.isFinite\(resetTimeMs\) && fraction <= 1\) \{\r?\n\s*const record = \{/,
      fromRegex: /if \(Number\.isFinite\(resetTimeMs\) && fraction < 1\) \{(\r?\n\s*const record = \{)/,
      to: (_m, g1) => `if (Number.isFinite(resetTimeMs) && fraction <= 1) {${g1}`,
    },
    {
      name: 'persist-live-top-level-fraction',
      alreadyRegex: /lastAt: now,\r?\n\s*fraction,\r?\n\s*checkpoints: activeCheckpoints,/,
      fromRegex: /(lastAt: now,\r?\n)(\s*)(checkpoints: activeCheckpoints,)/,
      to: (_m, g1, indent, g3) => `${g1}${indent}fraction,\n${indent}${g3}`,
    },
  ])
);

if (manifest && summary.some((s) => s.changed)) writeManifest(manifest);

console.log(JSON.stringify({ pluginVersion, versionTested, forcePoll, files: summary }, null, 2));

if (checkOnly) {
  const needs = summary.some((s) => s.results.some((r) => r.status === 'needs-patch'));
  process.exit(needs ? 1 : 0);
}
