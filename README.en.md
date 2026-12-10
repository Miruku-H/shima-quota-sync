# Shima Quota Sync

**English** | [简体中文](README.md)

Standalone, zero-UI, read-only Antigravity quota probe companion plugin and daemon for [Shima](https://github.com/Miruku-H/Shima).

- **Zero npm dependencies**: Pure Node.js >= 22 ESM.
- **Zero UI footprint**: Background-only Antigravity sidecar (`has_web_ui: false`) — no side panes, no DOM or `globalThis` injection, no localization overrides.
- **Independent & conflict-free**: Works **without** `agy-powertools`, and coexists 100% peacefully if `agy-powertools` is installed. Never breaks when third-party plugins update.

---

## Why This Exists

1. **No third-party UI plugin required**: Shima users who only want accurate local quota telemetry no longer need to install or patch a UI-heavy plugin.
2. **Fixes the 100% full-pool omission bug**: Persists every pool including untouched 100% buckets (`fraction: 1.0`, preserving `resetTimeMs` or `null` when untouched).
3. **Fixes weekly-exhaustion false-100%**: When a 7-day weekly bucket hits `0%` and upstream reports the 5-hour bucket as `{ remainingFraction: 1, disabled: true }`, records effective `fraction: 0` with the weekly `resetTimeMs` so Shima never falsely displays `100% Ready`.
4. **Privacy-first by design**: Account identifiers are immediately SHA-256 hashed in memory (`sha256(email.trim().toLowerCase()).slice(0, 16)`) before anything touches disk — **zero plaintext emails ever touch disk**.

---

## Architecture

### Dual Read-Only Transport

1. **Transport 1 — Direct Sidecar Language Server RPC (Primary, zero CDP)**
   - When installed as an Antigravity plugin, Antigravity launches the sidecar and injects `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`.
   - Strictly validates loopback-only addresses (`127.0.0.1`, `localhost`, `::1`), posts read-only `RetrieveUserQuotaSummary` (plus best-effort `GetUserStatus` for hashed multi-account keying), and handles self-signed loopback TLS cleanly without disabling global TLS verification.
   - Requires no DevTools port and no shortcut modifications.
2. **Transport 2 — Ephemeral Read-Only CDP Fallback (Automatic / Standalone)**
   - If direct LS RPC is unavailable or rejected, reads `DevToolsActivePort` (cross-platform Windows / macOS / Linux paths), opens a single ephemeral WebSocket to evaluate `RetrieveUserQuotaSummary` read-only, and closes the socket immediately.
   - Zero persistent injection, zero `/main.js` scraping, zero relaunch popups.

### Local Storage Format

Atomically writes (`tmp + fsync + rename`) to:

```text
%USERPROFILE%\.gemini\antigravity\plugin_data\shima-quota-sync\
├── quota-samples.json      # Multi-account pool snapshots (top-level fraction + checkpoints)
├── account-timeline.json   # Account switch history (16-hex hashed keys only)
└── sync-status.json        # Non-PII transport and sync diagnostics
```

Polling defaults to every **20 seconds** (`SHIMA_QUOTA_POLL_MS` or `--interval`), with exponential backoff up to 120 seconds when Antigravity is not running.

---

## Quick Start (Windows)

### Option A: Official Antigravity Background Plugin (Recommended)

Requires **Node.js >= 22.0.0**.

```powershell
git clone https://github.com/Miruku-H/shima-quota-sync.git
cd shima-quota-sync
.\install.ps1
```

`install.ps1` copies only the runtime plugin files into `%USERPROFILE%\.gemini\config\plugins\shima-quota-sync`. It never modifies `agy-powertools` or `config.json`. Restart Antigravity to activate the background sidecar.

### Option B: Opt-In CDP Shortcut Setup (Without `agy-powertools`)

If you do not have `agy-powertools` installed (or uninstalled it) and want the ephemeral CDP fallback available:

```powershell
# Read-only inspection of Antigravity .lnk shortcuts
.\setup-shortcut.ps1 -Check

# Safely append --remote-debugging-port=0 (backs up original arguments)
.\setup-shortcut.ps1

# Revert only shortcuts modified by this script
.\setup-shortcut.ps1 -Restore
```

Or run both in one step: `.\install.ps1 -WithShortcut`.

### Option C: Standalone CLI / Daemon

Run directly without installing the plugin:

```bash
# Run a single probe and write snapshots
node bin/shima-quota-sync.mjs --once

# Run continuous background polling (default 20s)
node bin/shima-quota-sync.mjs --daemon

# Print current local status and bucket summary (zero PII)
node bin/shima-quota-sync.mjs --status

# Custom output directory and interval
node bin/shima-quota-sync.mjs --daemon --dir /path/to/data --interval 30000
```

---

## Uninstall

```powershell
.\uninstall.ps1
```

- Removes only the `shima-quota-sync` plugin directory (preserves local history unless `-RemoveData` is passed).
- Never touches `agy-powertools`, `config.json`, or any Antigravity shortcut launch flags.

---

## Privacy Guarantee

- **Zero plaintext email on disk**: Emails are hashed immediately in memory to 16 lowercase hex chars (`sha256(email.trim().toLowerCase()).slice(0, 16)`) before serialization. Fully compatible with Shima `v1.0.1+` per-install salted HMAC-SHA256 account keys.
- **Strict loopback-only networking**: Refuses non-loopback `ANTIGRAVITY_LS_ADDRESS` and non-loopback CDP WebSocket URLs.
- **No cloud uploads or telemetry**: Strictly local read-only polling and local JSON output.

---

## Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `SHIMA_QUOTA_SYNC_DIR` | Output directory for snapshots | `~/.gemini/antigravity/plugin_data/shima-quota-sync` |
| `SHIMA_QUOTA_POLL_MS` | Daemon poll interval in ms (min 5000) | `20000` |
| `SHIMA_QUOTA_FORCE_REFRESH` | Set to `0` to read the language server cached quota (Antigravity 2.39+ only refreshes it on forced requests) | `1` |
| `SHIMA_DEVTOOLS_PORT_FILE` | Custom `DevToolsActivePort` path | Platform default |
| `SHIMA_APP_STORAGE_FILE` | Custom `app_storage.json` path | Platform default |

---

## Troubleshooting

1. **`devtools-port-file-missing` in `--status`**:
   - In plugin mode, restart Antigravity so the background sidecar launches with `ANTIGRAVITY_LS_ADDRESS`.
   - In standalone mode without `agy-powertools`, run `.\setup-shortcut.ps1` and relaunch Antigravity via its shortcut.
2. **Node.js version error**: Install Node.js 22+ (required for built-in `WebSocket`).
3. **Run offline tests**:
   ```bash
   node --test test/quota-sync.test.mjs
   ```
4. **Quota only changes after opening Antigravity's quota panel**: since Antigravity 2.39 the language server caches `RetrieveUserQuotaSummary` and only refetches upstream for requests carrying `forceRefresh`. Upgrade to v1.0.1+ (forced refresh by default) and make sure `SHIMA_QUOTA_FORCE_REFRESH` is not set to `0`.
5. **Reinstalling while Antigravity is running**: since v1.0.1 `install.ps1` overwrites files in place instead of deleting the `sidecars/quota-sync` folder the sidecar is using. Older installers could fail halfway and leave `main.mjs` missing; rerun the new `install.ps1` to recover.

---

## Legacy `agy-powertools` Patcher (Optional / Deprecated)

The older in-place `agy-powertools` patch script has been moved to [`legacy/patch-agy-powertools-quota.mjs`](legacy/patch-agy-powertools-quota.mjs) and upgraded with hash-bound safe backups plus the `fraction <= 1` persistence fix. Prefer the standalone `shima-quota-sync` plugin above so third-party plugin files stay untouched.

## License

[MIT](LICENSE)
