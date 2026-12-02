#!/usr/bin/env node
// Idempotent patcher for local agy-powertools (v2.19.8+) to refresh quota every 20s
// (including when Antigravity is minimized/backgrounded and regardless of UI quota toggles)
// and persist live top-level `fraction` in quota-samples.json so IslandX reflects even
// sub-0.5% quota drops immediately.
// Usage:
//   node patch-agy-powertools-quota.mjs           # apply patch
//   node patch-agy-powertools-quota.mjs --check   # verify only
//   node patch-agy-powertools-quota.mjs --restore # restore .orig-backup files

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const checkOnly = process.argv.includes('--check');
const restoreOnly = process.argv.includes('--restore');
const pluginLib = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-powertools', 'lib');
const nativeUiPath = path.join(pluginLib, 'native-ui.js');
const quotaPath = path.join(pluginLib, 'quota.mjs');

if (restoreOnly) {
  const restored = [];
  for (const filePath of [nativeUiPath, quotaPath]) {
    const bakPath = filePath + '.orig-backup';
    if (fs.existsSync(bakPath)) {
      fs.copyFileSync(bakPath, filePath);
      restored.push({ file: path.basename(filePath), status: 'restored' });
    } else {
      restored.push({ file: path.basename(filePath), status: 'no-backup' });
    }
  }
  console.log(JSON.stringify(restored, null, 2));
  process.exit(0);
}

function patchFile(filePath, transforms) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing file: ${filePath}`);
  }
  const orig = fs.readFileSync(filePath, 'utf8');
  let cur = orig;
  const results = [];

  for (const t of transforms) {
    if (t.alreadyRegex.test(cur)) {
      results.push({ name: t.name, status: 'already-patched' });
      continue;
    }
    if (!t.fromRegex.test(cur)) {
      throw new Error(`[${path.basename(filePath)}] Anchor not found for: ${t.name}`);
    }
    cur = cur.replace(t.fromRegex, t.to);
    if (!t.alreadyRegex.test(cur)) {
      throw new Error(`[${path.basename(filePath)}] Post-check failed for: ${t.name}`);
    }
    results.push({ name: t.name, status: checkOnly ? 'needs-patch' : 'patched' });
  }

  if (!checkOnly && cur !== orig) {
    const bakPath = filePath + '.orig-backup';
    if (!fs.existsSync(bakPath)) {
      fs.writeFileSync(bakPath, orig, 'utf8');
    }
    fs.writeFileSync(filePath, cur, 'utf8');
  }

  return { file: path.basename(filePath), changed: cur !== orig, results };
}

const nativeUiRes = patchFile(nativeUiPath, [
  {
    name: 'quota-poll-intervals-20s',
    alreadyRegex: /const ACCOUNT_POLL_MS = 20000;\r?\n\s*const ACCOUNT_FAIL_BACKOFF_MS = 10000;\r?\n\s*const TURN_FINISH_PASSIVE_MIN_GAP_MS = 5000;\r?\n\s*const MANUAL_FORCE_COOLDOWN_MS = 18000;/,
    fromRegex: /const ACCOUNT_POLL_MS = \d+;\r?\n(\s*)const ACCOUNT_FAIL_BACKOFF_MS = \d+;\r?\n\s*const TURN_FINISH_PASSIVE_MIN_GAP_MS = \d+;\r?\n\s*const MANUAL_FORCE_COOLDOWN_MS = \d+;/,
    to: (_m, indent) =>
      `const ACCOUNT_POLL_MS = 20000;\n${indent}const ACCOUNT_FAIL_BACKOFF_MS = 10000;\n${indent}const TURN_FINISH_PASSIVE_MIN_GAP_MS = 5000;\n${indent}const MANUAL_FORCE_COOLDOWN_MS = 18000;`,
  },
  {
    name: 'always-sync-when-enabled',
    alreadyRegex: /function needsBackgroundQuotaSync\(\) \{\r?\n\s*return Boolean\(options\.enabled\); \/\/ islandx-20s-sync\r?\n\s*\}/,
    fromRegex: /function needsBackgroundQuotaSync\(\) \{\r?\n(\s*)if \(!options\.enabled\) return false;\r?\n[\s\S]*?\r?\n\s*\}/,
    to: (_m, indent) =>
      `function needsBackgroundQuotaSync() {\n${indent}return Boolean(options.enabled); // islandx-20s-sync\n${indent.slice(0, Math.max(0, indent.length - 2))}}`,
  },
  {
    name: 'force-poll-on-20s-interval',
    alreadyRegex: /void refreshAccount\(true, \{ forceSource: 'islandx-poll' \}\)\.catch\(\(\) => \{\}\);/,
    fromRegex: /(\s*)else if \(needsBackgroundQuotaSync\(\) && canRetryFail &&\r?\n(\s*)nowMs - lastAccountAt >= \(turnJustFinished \? TURN_FINISH_PASSIVE_MIN_GAP_MS : ACCOUNT_POLL_MS\)\) \{\r?\n(\s*)void refreshAccount\(false\)\.catch\(\(\) => \{\}\);/,
    to: (_m, i1, i2, i3) =>
      `${i1}else if (needsBackgroundQuotaSync() && canRetryFail &&\n${i2}nowMs - lastAccountAt >= (turnJustFinished ? TURN_FINISH_PASSIVE_MIN_GAP_MS : ACCOUNT_POLL_MS)) {\n${i3}void refreshAccount(true, { forceSource: 'islandx-poll' }).catch(() => {});`,
  },
  {
    name: 'background-hidden-20s-quota-refresh',
    alreadyRegex: /if \(typeof document\?\.visibilityState === 'string' && document\.visibilityState === 'hidden'\) \{\r?\n\s*const nowMs = Date\.now\(\);/,
    fromRegex: /(\s*)if \(typeof document\?\.visibilityState === 'string' && document\.visibilityState === 'hidden'\) return;/,
    to: (_m, indent) =>
      `${indent}if (typeof document?.visibilityState === 'string' && document.visibilityState === 'hidden') {\n` +
      `${indent}  const nowMs = Date.now();\n` +
      `${indent}  const canRetryFail = !lastAccountFailAt || nowMs - lastAccountFailAt > ACCOUNT_FAIL_BACKOFF_MS;\n` +
      `${indent}  if (options.enabled && canRetryFail && nowMs - lastAccountAt >= ACCOUNT_POLL_MS) {\n` +
      `${indent}    void refreshAccount(true, { forceSource: 'islandx-poll' }).catch(() => {});\n` +
      `${indent}  }\n` +
      `${indent}  return;\n` +
      `${indent}}`,
  },
]);

const quotaRes = patchFile(quotaPath, [
  {
    name: 'persist-live-top-level-fraction',
    alreadyRegex: /lastAt: now,\r?\n\s*fraction,\r?\n\s*checkpoints: activeCheckpoints,/,
    fromRegex: /(lastAt: now,\r?\n)(\s*)(checkpoints: activeCheckpoints,)/,
    to: (_m, g1, indent, g3) => `${g1}${indent}fraction,\n${indent}${g3}`,
  },
]);

const summary = [nativeUiRes, quotaRes];
console.log(JSON.stringify(summary, null, 2));

if (checkOnly) {
  const needs = summary.some(s => s.results.some(r => r.status !== 'already-patched'));
  process.exit(needs ? 1 : 0);
}
