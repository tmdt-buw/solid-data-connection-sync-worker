# Managed data imports

Data Connection exposes operator-provisioned imports alongside personal HTTP and stream connections. The built-in recipes preserve the existing Wuppertal filenames and representation formats: UDSP sensor arrays, Element IoT bicycle arrays, and seven health/environment providers. They run inside the existing worker; the old `/srv` Python files are no longer needed after a verified takeover.

## Operation and access

`managed-imports.sqlite`, beside the participant database, stores definitions, individual schedules, leases and execution reports. Credentials (including Element IoT's query key) are encrypted with the existing worker key, authenticated to the owner WebID and import ID. They are neither returned by the API nor passed through subprocess arguments/environment. Back up the database and retain its worker encryption key together with the stack's protected secrets.

The Pod owner can manage their imports after a normal Solid login. Explicitly configured operators additionally require current administrator status from the profile YAML, asserted by the authenticated gateway. The UI allows pausing, scheduling and running an import; changing its owner, source recipe, credential or Pod root requires an operator-side provisioning command. There is no arbitrary script execution or shell command field.

Schedules use UTC: either a daily time or an interval of 10 minutes to seven days after successful completion. Failed runs retry after ten minutes. One import runs at a time; database leases also prevent duplicate workers from executing the same definition. Data preparation, transfer sizes, ZIP extraction, output count and runtime are bounded. A stopped or restarted worker retains state and retries; failures never advance the last successful import time.

## Storage compatibility

All source requests use the worker's public-address DNS-pinned transport and the recipe's exact host allowlist. Recipe transformations run in a child process with no credentials, no direct HTTP or Pod operations, and no inherited application environment. The parent prepares every output before beginning writes. The UBA source now uses `luftdaten.umweltbundesamt.de/api/air-data/v3`; target filenames remain unchanged.

Append recipes read the existing Pod array, retain its entries and order, and append only unseen records newer than its latest timestamp. Existing arrays may be up to 128 MiB; they are never truncated or silently replaced when malformed. The Element IoT request retains the legacy 100-reading window per sensor. This does not backfill measurements the source no longer includes; adjust collection frequency or implement a documented provider paging/cursor strategy if a larger window becomes necessary.

Stable files are updated conditionally using strong ETags. Timestamped snapshots are create-only. Each changed resource is backed up locally before the write and fetched afterward to verify its hash. All successful HTTP statuses, including CSS's 205, are accepted. Conflicting concurrent writes are reread and merged; unresolved conflicts stop the import. A provider containing multiple files is not a distributed transaction: if a later write fails, prior verified files remain and the next run retries. Before-images under `/data/import-backups/<id>/<run>/` allow repair; the most recent seven run directories and 100 run reports per import are retained. The independent pre-migration server backup is never removed by this retention rule.

## Test and takeover

Test definitions must target the owner's `connections/test/` namespace. Use a new private subtree and seed it from backed-up histories, then verify exact preservation of existing records, provider outputs, access control and the UI before touching production.

Provision through `node scripts/manage-imports.mjs seed`, supplying a JSON object on stdin:

```json
{
  "definition": {
    "id": "wuppertal-openmeteo",
    "provider": "openmeteo",
    "ownerWebId": "https://pod.example/alice/profile/card#me",
    "operators": ["https://pod.example/operator/profile/card#me"],
    "targetBase": "https://pod.example/alice/connections/test/imports/health/",
    "schedule": {"kind": "interval", "seconds": 3600},
    "enabled": false,
    "activated": true
  },
  "credentials": {"issuer": "https://pod.example", "clientId": "...", "clientSecret": "...", "sourceSecret": ""}
}
```

`activated: true` approves the target for a manual verification; `enabled: false` keeps automatic collection paused. Never expose the credentials file or send it through command-line arguments. `verify`, `activate` and `pause` take `{"id":"..."}` on stdin. Activation requires a successful replacement run. Recheck that no legacy process is running and keep the cutover away from its next scheduled start. Back up the current crontab; after each replacement is verified, comment out only its old entry and enable its replacement. For the health batch, verify all seven recipes before retiring its one Cron entry. On rollback, pause the new import before restoring the old Cron entry to prevent two writers. Existing local history files must be refreshed from the Pod before re-enabling a legacy append script; otherwise its stale local copy could overwrite newer Pod records.

No catalog entries, existing ACLs, MQTT flows, personal connections or historical files are deleted by this migration.
