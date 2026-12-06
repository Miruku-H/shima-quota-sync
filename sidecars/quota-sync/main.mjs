import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../../lib/daemon.mjs';

export function startSidecar(options = {}) {
  const daemon = startDaemon({
    env: options.env || process.env,
    log: (msg) => {
      if (!options.silent) {
        process.stderr.write(`[shima-quota-sync] ${msg}\n`);
      }
    },
    ...options,
  });

  if (options.registerSignals !== false) {
    const shutdown = () => {
      daemon.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  return daemon;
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
  startSidecar();
}
