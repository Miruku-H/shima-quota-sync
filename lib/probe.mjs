import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { hashAccountId } from './store.mjs';

export const DEFAULT_PROBE_TIMEOUT_MS = 4000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const QUOTA_RPC_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
const USER_STATUS_RPC_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';

// Antigravity 2.39+ language server caches RetrieveUserQuotaSummary and only re-fetches
// from upstream when the request carries force_refresh (the native quota panel does this).
// Without it every poll returns the snapshot cached at the last UI open.
export const QUOTA_FORCE_BODY = '{"forceRefresh":true}';
export const QUOTA_CACHED_BODY = '{}';

export function resolveQuotaRequestBody(env = process.env) {
  return String(env?.SHIMA_QUOTA_FORCE_REFRESH ?? '').trim() === '0' ? QUOTA_CACHED_BODY : QUOTA_FORCE_BODY;
}

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

/**
 * Validates ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN strictly for loopback-only access.
 * Prevents ever leaking CSRF tokens to non-loopback hosts.
 */
export function resolveLoopbackLsConfig(env = process.env) {
  const rawAddress = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddress || !csrfToken) return null;
  if (/[\s\x00-\x1f\x7f\\]/.test(rawAddress) || CONTROL_CHARS_RE.test(csrfToken)) return null;

  let explicitScheme = null;
  let candidateUrl = rawAddress;
  if (/^https:\/\//i.test(rawAddress)) {
    explicitScheme = 'https:';
  } else if (/^http:\/\//i.test(rawAddress)) {
    explicitScheme = 'http:';
  } else if (rawAddress.includes('://')) {
    return null;
  } else {
    candidateUrl = `http://${rawAddress}`;
  }

  let parsed;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) return null;
  if (!isLoopbackHostname(parsed.hostname)) return null;

  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const hostname = parsed.hostname.toLowerCase();
  return {
    scheme: explicitScheme,
    hostname,
    port,
    csrfToken,
  };
}

export function getAntigravityUserDataDir({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (platform === 'win32') {
    const appData =
      env?.APPDATA ||
      (env?.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Roaming') : path.join(homeDir, 'AppData', 'Roaming'));
    return path.join(appData, 'Antigravity');
  }

  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
  }

  const xdgConfig = env?.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'Antigravity');
}

export function getDevToolsPortFilePath({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (env?.SHIMA_DEVTOOLS_PORT_FILE) return env.SHIMA_DEVTOOLS_PORT_FILE;
  if (env?.PORT_FILE) return env.PORT_FILE;
  return path.join(getAntigravityUserDataDir({ platform, env, homeDir }), 'DevToolsActivePort');
}

export function getAppStoragePath({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (env?.SHIMA_APP_STORAGE_FILE) return env.SHIMA_APP_STORAGE_FILE;
  return path.join(getAntigravityUserDataDir({ platform, env, homeDir }), 'app_storage.json');
}

/**
 * Reads active login email from Antigravity's app_storage.json and immediately hashes it.
 * Never returns or logs the plaintext email.
 */
export function readHashedAccountFromAppStorage({
  appStoragePath,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  fsImpl = fs,
} = {}) {
  const filePath = appStoragePath || getAppStoragePath({ platform, env, homeDir });
  if (!filePath) return '';
  try {
    if (!fsImpl.existsSync(filePath)) return '';
    const raw = fsImpl.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const candidate = parsed['agy.onboarding.lastLoginUsername'] ?? parsed['jetski.onboarding.lastLoginUsername'] ?? '';
    return hashAccountId(typeof candidate === 'string' ? candidate : '');
  } catch {
    return '';
  }
}

export function extractGroupsFromQuotaResponse(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (Array.isArray(payload.response?.groups)) return payload.response.groups;
  if (Array.isArray(payload.groups)) return payload.groups;
  return null;
}

function extractEmailFromUserStatus(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const raw = payload.userStatus?.email ?? payload.email ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function defaultLoopbackRequest({
  protocol,
  hostname,
  port,
  rpcPath,
  method = 'POST',
  headers = {},
  body = '',
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  httpImpl = http,
  httpsImpl = https,
}) {
  if (!isLoopbackHostname(hostname)) {
    return Promise.reject(new Error('Non-loopback host rejected'));
  }

  const isHttps = protocol === 'https:';
  const transport = isHttps ? httpsImpl : httpImpl;
  const normalizedHost = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };

    const reqOptions = {
      hostname: normalizedHost,
      port,
      path: rpcPath,
      method,
      headers,
      timeout: timeoutMs,
      ...(isHttps ? { rejectUnauthorized: false } : {}),
    };

    const req = transport.request(reqOptions, (res) => {
      const chunks = [];
      let totalBytes = 0;

      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('Response exceeded size limit'));
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {}
        done(null, { status: res.statusCode || 0, json, text });
      });

      res.on('error', (err) => done(err));
    });

    req.on('timeout', () => {
      req.destroy(new Error('Loopback request timed out'));
    });
    req.on('error', (err) => done(err));

    if (body) req.write(body);
    req.end();
  });
}

/**
 * Transport 1: Direct Antigravity Sidecar -> Language Server Connect-RPC over loopback.
 * Zero CDP, zero shortcut flags, zero UI injection.
 */
export async function probeViaLanguageServer({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  requestFn = defaultLoopbackRequest,
  httpImpl = http,
  httpsImpl = https,
  fsImpl = fs,
  appStoragePath,
  nowMs = Date.now(),
} = {}) {
  const config = resolveLoopbackLsConfig(env);
  if (!config) {
    return { ok: false, transport: 'ls-rpc', reason: 'ls-env-unavailable' };
  }

  const headers = {
    'content-type': 'application/json',
    'connect-protocol-version': '1',
    'x-codeium-csrf-token': config.csrfToken,
  };
  const body = '{}';
  const quotaBody = resolveQuotaRequestBody(env);
  const protocols = config.scheme === 'https:' ? ['https:', 'http:'] : ['http:', 'https:'];

  let workingProtocol = null;
  let reachedProtocol = null;
  let quotaPayload = null;
  let lastStatus = 0;
  let lastReason = 'ls-request-failed';

  const requestQuota = (protocol, requestBody) => requestFn({
    protocol,
    hostname: config.hostname,
    port: config.port,
    rpcPath: QUOTA_RPC_PATH,
    method: 'POST',
    headers,
    body: requestBody,
    timeoutMs,
    httpImpl,
    httpsImpl,
  });

  for (let i = 0; i < protocols.length; i++) {
    const protocol = protocols[i];
    try {
      const res = await requestQuota(protocol, quotaBody);

      lastStatus = Number(res?.status) || 0;
      if (lastStatus >= 200 && lastStatus < 300) {
        const groups = extractGroupsFromQuotaResponse(res.json);
        if (groups) {
          workingProtocol = protocol;
          quotaPayload = groups;
          break;
        }
        reachedProtocol = protocol;
        lastReason = 'ls-invalid-payload';
        break;
      }

      // HTTP 400 ("Client sent an HTTP request to an HTTPS server") warrants protocol switch.
      if (lastStatus === 400 && i + 1 < protocols.length) {
        continue;
      }

      reachedProtocol = protocol;
      lastReason = `ls-http-${lastStatus || 'unknown'}`;
      break;
    } catch (err) {
      lastReason = err?.code || 'ls-network-error';
      if (i + 1 < protocols.length) {
        continue;
      }
    }
  }

  // Forced upstream refresh rejected (e.g. transient upstream error): serve the LS cached
  // snapshot instead of dropping to CDP or reporting a hard failure.
  if (!quotaPayload && reachedProtocol && quotaBody !== QUOTA_CACHED_BODY) {
    try {
      const res = await requestQuota(reachedProtocol, QUOTA_CACHED_BODY);
      const status = Number(res?.status) || 0;
      const groups = status >= 200 && status < 300 ? extractGroupsFromQuotaResponse(res.json) : null;
      if (groups) {
        workingProtocol = reachedProtocol;
        quotaPayload = groups;
      }
    } catch {}
  }

  if (!quotaPayload || !workingProtocol) {
    return { ok: false, transport: 'ls-rpc', status: lastStatus, reason: lastReason };
  }

  // Best-effort GetUserStatus to identify the active account, immediately hashed.
  let accountHash = '';
  try {
    const userRes = await requestFn({
      protocol: workingProtocol,
      hostname: config.hostname,
      port: config.port,
      rpcPath: USER_STATUS_RPC_PATH,
      method: 'POST',
      headers,
      body,
      timeoutMs: Math.min(timeoutMs, 2500),
      httpImpl,
      httpsImpl,
    });
    if (userRes && userRes.status >= 200 && userRes.status < 300) {
      accountHash = hashAccountId(extractEmailFromUserStatus(userRes.json));
    }
  } catch {}

  if (!accountHash) {
    accountHash = readHashedAccountFromAppStorage({ appStoragePath, platform, env, homeDir, fsImpl });
  }

  return {
    ok: true,
    transport: 'ls-rpc',
    groups: quotaPayload,
    accountHash,
    fetchedAtMs: nowMs,
  };
}

function isLoopbackWsUrl(wsUrl) {
  try {
    const parsed = new URL(wsUrl);
    return (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') && isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export const CDP_EVAL_EXPRESSION = `(async () => {
  const token = window.__APP_CONFIG__?.csrfToken || window.__realHeaders?.['x-codeium-csrf-token'];
  if (!token) return null;
  const headers = {
    'content-type': 'application/json',
    'connect-protocol-version': '1',
    'x-codeium-csrf-token': token
  };
  let quotaResp = await fetch('${QUOTA_RPC_PATH}', {
    method: 'POST',
    headers,
    body: '${QUOTA_FORCE_BODY}'
  });
  if (!quotaResp.ok) {
    quotaResp = await fetch('${QUOTA_RPC_PATH}', {
      method: 'POST',
      headers,
      body: '{}'
    });
  }
  if (!quotaResp.ok) return null;
  const quota = await quotaResp.json();
  let email = window.__APP_CONFIG__?.userStatus?.email || '';
  if (!email) {
    try {
      const userResp = await fetch('${USER_STATUS_RPC_PATH}', {
        method: 'POST',
        headers,
        body: '{}'
      });
      if (userResp.ok) {
        const userJson = await userResp.json();
        email = userJson?.userStatus?.email || userJson?.email || '';
      }
    } catch (_) {}
  }
  return { quota, email };
})()`;

/**
 * Runs a single ephemeral read-only Runtime.evaluate against a loopback CDP target
 * and immediately closes the WebSocket.
 */
export function evaluateQuotaOnCdpTarget(wsUrl, {
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  if (typeof WebSocketImpl !== 'function') {
    return Promise.reject(new Error('Node.js >= 22.0.0 is required (global WebSocket unavailable).'));
  }
  if (!isLoopbackWsUrl(wsUrl)) {
    return Promise.resolve(null);
  }

  return new Promise((resolveWs) => {
    let settled = false;
    let ws = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {}
      resolveWs(val);
    };

    try {
      ws = new WebSocketImpl(wsUrl);
    } catch {
      finish(null);
      return;
    }

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    const rpcId = 1;
    const onMessage = (evt) => {
      try {
        const data = JSON.parse(typeof evt?.data === 'string' ? evt.data : String(evt?.data || ''));
        if (data.id === rpcId) {
          finish(data.result?.result?.value ?? null);
        }
      } catch {}
    };

    ws.addEventListener?.('message', onMessage);
    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({
          id: rpcId,
          method: 'Runtime.evaluate',
          params: {
            expression: CDP_EVAL_EXPRESSION,
            awaitPromise: true,
            returnByValue: true,
          },
        }));
      } catch {
        finish(null);
      }
    };
    ws.onerror = () => finish(null);
    ws.onclose = () => finish(null);
  });
}

async function fetchCdpTargets(port, { timeoutMs, fetchImpl, requestFn = defaultLoopbackRequest, httpImpl = http }) {
  if (typeof fetchImpl === 'function') {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || !res.ok) return null;
    const targets = await res.json();
    return Array.isArray(targets) ? targets : null;
  }

  const res = await requestFn({
    protocol: 'http:',
    hostname: '127.0.0.1',
    port,
    rpcPath: '/json',
    method: 'GET',
    headers: {},
    body: '',
    timeoutMs,
    httpImpl,
  });
  if (!res || res.status < 200 || res.status >= 300) return null;
  return Array.isArray(res.json) ? res.json : null;
}

/**
 * Transport 2: Ephemeral read-only CDP fallback modeled after antigravity-quota-widget's sync_worker.js.
 * Zero persistent injection, zero DOM/globalThis mutation, zero relaunch popups.
 */
export async function probeViaCdp({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  portFilePath,
  appStoragePath,
  fetchImpl,
  requestFn = defaultLoopbackRequest,
  httpImpl = http,
  WebSocketImpl = globalThis.WebSocket,
  fsImpl = fs,
  nowMs = Date.now(),
} = {}) {
  if (typeof WebSocketImpl !== 'function') {
    return { ok: false, transport: 'cdp', reason: 'websocket-unavailable' };
  }

  const resolvedPortFile = portFilePath || getDevToolsPortFilePath({ platform, env, homeDir });
  if (!resolvedPortFile || !fsImpl.existsSync(resolvedPortFile)) {
    return { ok: false, transport: 'cdp', reason: 'devtools-port-file-missing' };
  }

  let port;
  try {
    const firstLine = fsImpl.readFileSync(resolvedPortFile, 'utf8').split(/\r?\n/)[0]?.trim();
    port = Number(firstLine);
  } catch {
    return { ok: false, transport: 'cdp', reason: 'devtools-port-read-failed' };
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, transport: 'cdp', reason: 'devtools-port-invalid' };
  }

  let targets;
  try {
    targets = await fetchCdpTargets(port, { timeoutMs, fetchImpl, requestFn, httpImpl });
  } catch {
    return { ok: false, transport: 'cdp', reason: 'cdp-targets-unreachable' };
  }

  if (!Array.isArray(targets)) {
    return { ok: false, transport: 'cdp', reason: 'cdp-targets-invalid' };
  }

  const pageTargets = targets.filter(
    (t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && isLoopbackWsUrl(t.webSocketDebuggerUrl)
  );

  for (const page of pageTargets) {
    let evalVal;
    try {
      evalVal = await evaluateQuotaOnCdpTarget(page.webSocketDebuggerUrl, { timeoutMs, WebSocketImpl });
    } catch {
      continue;
    }

    if (!evalVal || typeof evalVal !== 'object') continue;
    const groups = extractGroupsFromQuotaResponse(evalVal.quota ?? evalVal);
    if (!groups) continue;

    let accountHash = hashAccountId(typeof evalVal.email === 'string' ? evalVal.email : '');
    if (!accountHash) {
      accountHash = readHashedAccountFromAppStorage({ appStoragePath, platform, env, homeDir, fsImpl });
    }

    return {
      ok: true,
      transport: 'cdp',
      groups,
      accountHash,
      fetchedAtMs: nowMs,
    };
  }

  return { ok: false, transport: 'cdp', reason: 'cdp-no-quota-target' };
}

/**
 * Dual-transport read-only quota probe:
 * 1. Direct sidecar LS RPC when ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN are available.
 * 2. Automatic fallback to ephemeral CDP when LS RPC is absent or rejected.
 */
export async function probeQuota(options = {}) {
  const mode = options.transport || 'auto';
  const attempts = [];

  if (mode === 'auto' || mode === 'ls-rpc') {
    const lsRes = await probeViaLanguageServer(options);
    if (lsRes.ok) return lsRes;
    attempts.push({ transport: 'ls-rpc', reason: lsRes.reason, status: lsRes.status || 0 });
    if (mode === 'ls-rpc') {
      return { ok: false, reason: lsRes.reason, attempts };
    }
  }

  if (mode === 'auto' || mode === 'cdp') {
    const cdpRes = await probeViaCdp(options);
    if (cdpRes.ok) return cdpRes;
    attempts.push({ transport: 'cdp', reason: cdpRes.reason });
  }

  const lastReason = attempts[attempts.length - 1]?.reason || 'probe-failed';
  return { ok: false, reason: lastReason, attempts };
}
