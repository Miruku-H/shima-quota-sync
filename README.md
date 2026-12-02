# islandx-agy-quota-sync

Optional local helper script to enable 20-second background quota syncing for `agy-powertools` (`v2.19.8+`) when paired with IslandX.

> Draft README — to be expanded before publishing.

## Usage

```bash
node patch-agy-powertools-quota.mjs           # Apply patch (creates .orig-backup automatically)
node patch-agy-powertools-quota.mjs --check   # Verify patch status
node patch-agy-powertools-quota.mjs --restore # Restore original files from backup
```

Restart Antigravity after applying or restoring the patch.
