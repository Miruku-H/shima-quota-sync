# Changelog

## v1.0.1 (2026-12-10)

- Fix: quota stayed frozen on Antigravity 2.39+ until the native quota panel was opened. The language server now caches `RetrieveUserQuotaSummary` and only refetches upstream when `forceRefresh` is set, so the probe sends `{"forceRefresh":true}` (LS RPC and CDP fallback) and falls back to the cached summary if the forced request is rejected. Opt out with `SHIMA_QUOTA_FORCE_REFRESH=0`.
- Fix: `install.ps1` no longer deletes `sidecars/quota-sync` while the running sidecar holds it as its working directory (the delete failed halfway and left the folder empty). Files are now overwritten in place and stale files pruned.
- Tests: 21/21 (`node --test test/quota-sync.test.mjs`).

## v1.0.0 (2026-12-06)

- Standalone zero-dependency Antigravity background sidecar that polls quota every 20 seconds over the loopback language server RPC, with an ephemeral read-only CDP fallback, hashed account IDs and atomic snapshots for Shima.
