#!/usr/bin/env node
import fs from 'node:fs';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLL_INTERVAL_MS, resolvePollIntervalMs, startDaemon, syncOnce } from '../lib/daemon.mjs';
import { readStatusSummary, resolveDataDir } from '../lib/store.mjs';

const VALID_TRANSPORTS = new Set(['auto', 'ls-rpc', 'cdp']);

function readPackageVersion() {
  try {
    const pkgPath = new URL('../package.json', import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {}
  return '1.0.1';
}

export function formatHelp() {
  return [
    'shima-quota-sync — Zero-UI read-only Antigravity quota probe companion for Shima',
    '',
    'Usage:',
    '  node bin/shima-quota-sync.mjs [command] [options]',
    '',
    'Commands:',
    '  --once                 Run one read-only quota probe and write atomic snapshots',
    '  --daemon               Run background polling loop with exponential backoff',
    '  --status               Print local snapshot and sync status (zero PII)',
    '  -v, --version          Print version',
    '  -h, --help             Show this help message',
    '',
    'Options:',
    '  --dir <path>           Override output directory (env: SHIMA_QUOTA_SYNC_DIR)',
    `  --interval <ms>        Poll interval in ms for --daemon (default: ${DEFAULT_POLL_INTERVAL_MS}, env: SHIMA_QUOTA_POLL_MS)`,
    '  --transport <mode>     Probe transport: auto (default), ls-rpc, or cdp',
    '',
    'Environment variables:',
    '  SHIMA_QUOTA_SYNC_DIR     Output directory (default: ~/.gemini/antigravity/plugin_data/shima-quota-sync)',
    '  SHIMA_QUOTA_POLL_MS      Daemon poll interval in milliseconds (default: 20000, min: 5000)',
    '  SHIMA_QUOTA_FORCE_REFRESH Set to 0 to read the LS cached quota instead of forcing an upstream refresh',
    '  ANTIGRAVITY_LS_ADDRESS   Loopback Language Server address (injected automatically in sidecar mode)',
    '  ANTIGRAVITY_CSRF_TOKEN   Loopback Language Server CSRF token (injected automatically in sidecar mode)',
    '  SHIMA_DEVTOOLS_PORT_FILE Override path to DevToolsActivePort for CDP fallback',
  ].join('\n');
}

export function parseCliArgs(argv) {
  const opts = {
    mode: null,
    dir: null,
    intervalMs: null,
    transport: 'auto',
    error: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.mode = 'help';
      return opts;
    }
    if (arg === '--version' || arg === '-v') {
      opts.mode = 'version';
      return opts;
    }
    if (arg === '--once') {
      opts.mode = 'once';
      continue;
    }
    if (arg === '--daemon') {
      opts.mode = 'daemon';
      continue;
    }
    if (arg === '--status') {
      opts.mode = 'status';
      continue;
    }
    if (arg === '--dir') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        opts.error = 'Missing value for --dir';
        return opts;
      }
      opts.dir = next;
      continue;
    }
    if (arg.startsWith('--dir=')) {
      const value = arg.slice('--dir='.length);
      if (!value) {
        opts.error = 'Missing value for --dir';
        return opts;
      }
      opts.dir = value;
      continue;
    }
    if (arg === '--interval') {
      const next = argv[++i];
      const num = Number(next);
      if (!next || !Number.isFinite(num) || num <= 0) {
        opts.error = 'Invalid positive integer for --interval';
        return opts;
      }
      opts.intervalMs = Math.round(num);
      continue;
    }
    if (arg.startsWith('--interval=')) {
      const num = Number(arg.slice('--interval='.length));
      if (!Number.isFinite(num) || num <= 0) {
        opts.error = 'Invalid positive integer for --interval';
        return opts;
      }
      opts.intervalMs = Math.round(num);
      continue;
    }
    if (arg === '--transport') {
      const next = String(argv[++i] || '').trim().toLowerCase();
      if (!VALID_TRANSPORTS.has(next)) {
        opts.error = `Invalid --transport value: ${next || '(empty)'} (expected auto, ls-rpc, or cdp)`;
        return opts;
      }
      opts.transport = next;
      continue;
    }
    if (arg.startsWith('--transport=')) {
      const val = arg.slice('--transport='.length).trim().toLowerCase();
      if (!VALID_TRANSPORTS.has(val)) {
        opts.error = `Invalid --transport value: ${val || '(empty)'} (expected auto, ls-rpc, or cdp)`;
        return opts;
      }
      opts.transport = val;
      continue;
    }

    opts.error = `Unknown argument: ${arg}`;
    return opts;
  }

  if (!opts.mode) {
    opts.mode = 'help';
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const opts = parseCliArgs(argv);
  if (opts.error) {
    console.error(`Error: ${opts.error}\n`);
    console.error(formatHelp());
    return 2;
  }

  if (opts.mode === 'help') {
    console.log(formatHelp());
    return 0;
  }

  if (opts.mode === 'version') {
    console.log(readPackageVersion());
    return 0;
  }

  const dataDir = resolveDataDir({ dir: opts.dir, env });

  if (opts.mode === 'status') {
    const summary = readStatusSummary(dataDir);
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }

  if (opts.mode === 'once') {
    const res = await syncOnce({
      dir: dataDir,
      env,
      transport: opts.transport,
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (opts.mode === 'daemon') {
    const intervalMs = resolvePollIntervalMs({ intervalMs: opts.intervalMs, env });
    const daemon = startDaemon({
      dir: dataDir,
      env,
      intervalMs,
      transport: opts.transport,
      log: (msg) => process.stderr.write(`[shima-quota-sync] ${msg}\n`),
    });

    process.stderr.write(
      `[shima-quota-sync] Daemon started (interval=${daemon.intervalMs}ms, transport=${opts.transport}, dir=${path.basename(dataDir)})\n`
    );

    await new Promise((resolve) => {
      const shutdown = () => {
        daemon.stop();
        resolve();
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
    return 0;
  }

  return 0;
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    let resolved = p;
    try {
      resolved = realpathSync(p);
    } catch {}
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
})();

if (isDirectRun) {
  runCli().then((code) => {
    process.exit(code);
  }).catch((err) => {
    console.error(`[shima-quota-sync] Fatal error: ${err?.message || err}`);
    process.exit(1);
  });
}
