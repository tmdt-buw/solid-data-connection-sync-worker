# Managed data imports

Data Connection lists provider imports together with personal HTTP, stream and Home Assistant connections under Connections. The shared search and filters include every connection type. Choose Add connection, then Import template, to create a supported provider import. The built-in recipes preserve the existing Wuppertal filenames and representation formats: UDSP sensor arrays, Element IoT bicycle arrays, and seven health/environment providers. They run inside the existing worker; the old `/srv` Python files are no longer needed after a verified takeover.

## Operation and access

`managed-imports.sqlite`, beside the participant database, stores definitions, individual schedules, leases and execution reports. Credentials (including Element IoT's query key) are encrypted with the existing worker key, authenticated to the owner WebID and import ID. They are neither returned by the API nor passed through subprocess arguments/environment. Back up the database and retain its worker encryption key together with the stack's protected secrets.

The Pod owner can manage their imports after a normal Solid login. Explicitly configured operators additionally require current administrator status from the profile YAML, asserted by the authenticated gateway. The UI supports creating imports, editing source parameters and rotating credentials, as well as pausing, scheduling and running them. Existing owner, provider and Pod target remain fixed to preserve historical addresses. Stable output names also remain fixed. Create a separate import for a different owner, provider, location name or destination. There is no arbitrary script execution or shell command field.

Schedules use UTC: either a daily time or an interval of 10 minutes to seven days after successful completion. Failed runs retry after ten minutes. One import runs at a time; database leases also prevent duplicate workers from executing the same definition. Data preparation, transfer sizes, ZIP extraction, output count and runtime are bounded. A stopped or restarted worker retains state and retries; failures never advance the last successful import time.

## Storage compatibility

All source requests use the worker's public-address DNS-pinned transport and the recipe's exact host allowlist. Recipe transformations run in a child process with no credentials, no direct HTTP or Pod operations, and no inherited application environment. The parent prepares every output before beginning writes. The UBA source now uses `luftdaten.umweltbundesamt.de/api/air-data/v3`; target filenames remain unchanged.

Append recipes read the existing Pod array and retain its entries, field values and order. UDSP appends only unseen newer observations. Bicycle imports additionally accept unseen older reading IDs and readings sharing an existing timestamp, so historical gaps can be filled. Existing arrays may be up to 128 MiB; they are never truncated or silently replaced when malformed.

Bicycle and UDSP templates default to ten-minute intervals. Existing schedules are changed explicitly through the import settings, never silently by a code update. Bicycle requests follow ELEMENT's documented `retrieve_after_id` / `retrieve_after` pagination and `after` / `before` bounds (manufacturer handbook section 19.4: https://portal.sensor-netze-bw.de/media/podio_files/ELEMENT_Handbuch_20220221.pdf). Each run uses bounded pages per counter and separate current and historical windows. `bicycle-sync-state.json` records unfinished pages and progress; it is written after all measurement arrays, with a conditional ETag and a before-image backup. A retry after a partial write deduplicates against the actual Pod data.

Current retrieval advances from the last covered time with a one-hour overlap by default. Historical retrieval works backward from the original latest measurement toward the earliest existing measurement, in 24-hour windows. A new empty history starts with seven days of requested coverage. These settings are editable in the import template. Pages exceeding the per-run budget retain their exact time bounds and cursor for the next run. An empty source response means that the source supplied no measurements for that window; it does not prove that the physical sensor measured continuously. The source may no longer retain older measurements. Existing records and their URLs are never removed. Environmental Monitoring already sorts bicycle records by measurement time before display.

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

## Create and edit in Data Connection

Choose Add connection, Import template, a built-in provider template, its source settings, a dedicated Pod folder and a schedule. Stored Pod credentials can be reused from an import the caller already manages; otherwise supply client credentials for a trusted Solid issuer. An administrator can create an import for another owner only after those credentials resolve to that exact WebID. Existing operators require current profile-admin status for every request. Secret values are never returned to the browser, and empty credential inputs retain existing values.

Test and preview authenticates the Pod owner, checks advertised read/write access, prepares source data and simulates history merging. It performs no Pod writes. Previews are asynchronous, bounded to two concurrent jobs, tied to the authenticated actor, valid for ten minutes and usable once. Source or credential edits require a fresh successful preview before saving. Concurrent definition edits and active import leases prevent overwriting newer settings. Daily schedules use UTC; intervals range from ten minutes to seven days. Schedule-only changes do not require a source preview.

A new import must use an empty dedicated target folder that does not overlap another registered import. Test imports are constrained to the owner's connections/test/ subtree. Missing parent folders are created with create-only conditions when an activated import actually runs. Existing templates and source defaults retain the migrated filenames and history behavior. Counter names associated with an existing device ID cannot be changed, and old files are never deleted when the selected counter list changes.

Supported source settings include UDSP URL/tenant on its allowed host, bicycle device IDs/names, coordinates and location names, warning-region codes, city selection, radii and station limits. API keys use the encrypted credential fields. Provider hosts remain allowlisted and all source requests use the existing DNS-pinned transport. Solid issuers are restricted to server-provisioned import issuers, the configured worker issuer and optionally WORKER_IMPORT_ALLOWED_ISSUERS (comma-separated trusted HTTPS issuers). Adding an arbitrary new provider transformation still requires a maintained recipe. For generic HTTP/stream connections, choose Own API or Stream in the same Add connection dialog.

These imports store resources without automatically creating catalog entries. Registering a new dataset in the Semantic Data Catalog still uses its profile validation. The editor does not modify catalog metadata or existing ACLs.


## Climate station Wuppertal and generic observation histories

The Wuppertal climate template reads station 104 current values from the public
Cismet GeoJSON mirror and retrieves missing historical measurements from the
Heidelberg bulk API. The source API key is entered as an encrypted import secret;
it is sent only to klima.rgeo.de. No source key is bundled in the code or template.
The default is a current-value check every ten minutes, historical retrieval every
hour, a 24-hour initial lookback, six-hour progress windows and a 30-minute overlap.
Successful initial catch-up can continue on successive runs; failures back off to
the configured historical interval while current values can still be collected.
The initial lookback in this template is limited to 31 days because the bulk API
has no documented end bound. All source responses retain the transport size limit.

Current GeoJSON is saved as current.geojson. weather-history.json indexes daily
measurement arrays. Cismet timestamps without offsets are interpreted in
Europe/Berlin, while Heidelberg UTC timestamps retain their explicit offsets.
Ambiguous/nonexistent local times are rejected instead of guessed. Wind-direction
labels such as 168 degrees SSO are reduced to numeric degrees. The two sources use
the same station, sensor and UTC timestamp identity; previously stored records are
never overwritten to resolve a duplicate. No catalog entries are created.

Own API connections offer the same generic observation engine through Storage
mode = Observation history. Configure a record timestamp JSON Pointer, identity
JSON Pointers and a timezone for timestamps without offsets. The API must return
an array after the optional response-path selection. A timestamp plus these identity
values defines a duplicate; late measurements are accepted even when newer records
already exist. Changed values with the same identity retain the first stored value.

Optional incremental retrieval expands {from}, {to} and {now} only in URL paths or
query parameters, using UTC ISO seconds. The source must honor the selected time
bounds or provide sufficiently small responses; returned records outside the window
are filtered. The starting lookback applies only to a new history. Subsequent runs
resume the last covered window with overlap, even when a window contains no data.

Observation mode uses a separate .observations.json index next to the configured
connection file and date-partitioned files. Existing original-file/response-history
outputs are untouched. The engine plans changes without writing, uses strong ETag
conditions, keeps before-images and verifies writes. It updates the coverage index
only after every data write succeeds. A failed index write can be retried without
duplicating records already saved. A changed timestamp/identity configuration must
use a separate target instead of reinterpreting an existing history. The worker
retains seven completed before-image backup folders per generic observation target.
