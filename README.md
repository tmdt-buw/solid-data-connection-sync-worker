# Solid Data Connection Sync Worker

Central background worker for Solid Dataspace data connections.

The worker runs independently from the browser. It reads Home Assistant and
Custom API connection settings from each participant's Solid Pod and writes
selected data snapshots back to the configured Pod document every ten minutes.

## Runtime

Required service credentials:

- `WORKER_WEBID`
- `WORKER_OIDC_ISSUER`
- `WORKER_CLIENT_ID`
- `WORKER_CLIENT_SECRET`

The Solid Dataspace Manager grants this service WebID access to each
participant's `connections/` container during onboarding or when a Home
Assistant connection is saved.

## Local Run

```bash
npm install
npm start
```

## Docker Compose

```bash
docker compose up -d --build
```

Expose the worker API to the Solid Dataspace Manager with:

```bash
SOLID_SYNC_WORKER_API_URL=http://localhost:8080
SOLID_SYNC_WORKER_WEBID=https://example.org/worker/profile/card#me
```

Health endpoint:

```bash
GET /health
```

Statistics health endpoint (contains no credentials, WebIDs, or Pod paths):

```bash
GET /statistics/health
```

Participant registration:

```bash
POST /participants
```

## Environmental Monitoring scenario

The optional Environmental Monitoring scheduler reuses the worker service WebID
and OIDC client. Every 30 seconds it discovers Solid Tours donors through one or
more Dataspace registries. For each donor and new `scenarioRunId` it makes at
most one custom `sdm:AccessRequest` for read-only access to the corresponding
restricted activity snapshot. A donor who is a member of multiple registries
still receives only one request; the contribution is associated with every
matching Dataspace partition. A successful authenticated GET, rather than an
inbox decision, is the proof that access was granted.

Enable it with:

```bash
ENVIRONMENTAL_SCENARIO_ENABLED=true
ENVIRONMENTAL_SCENARIO_REGISTRIES_JSON=[{"id":"test","label":"Test","url":"https://pod.example/registries/test/"}]
ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE=1
ENVIRONMENTAL_SCENARIO_POLL_SECONDS=30
ENVIRONMENTAL_SCENARIO_MAX_BYTES=2097152
ENVIRONMENTAL_SCENARIO_REQUEST_TIMEOUT_MS=20000
ENVIRONMENTAL_SCENARIO_MAX_REGISTRIES_PER_POLL=8
ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_ENTRIES_PER_POLL=64
ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_MEMBERS_PER_POLL=32
ENVIRONMENTAL_SCENARIO_DISCOVERY_TIMEOUT_MS=25000
```

When `ENVIRONMENTAL_SCENARIO_REGISTRIES_JSON` is empty, the scheduler reuses
`STATISTICS_REGISTRIES_JSON`. If neither contains registries, the previous
single-source `ENVIRONMENTAL_SCENARIO_OWNER_WEBID`,
`ENVIRONMENTAL_SCENARIO_MARKER_URL`, and
`ENVIRONMENTAL_SCENARIO_DATA_URL_PREFIX` settings remain a deployment-compatible
legacy fallback.

Environmental registry discovery is deliberately bounded per poll by registry,
entry, member, and time limits. Reaching a limit makes that discovery result
partial: previously known sources are retained rather than mistakenly removed.
Only routes meeting the configured contributor minimum enter the public
scenario response. The default minimum is one, so route geometry and derived
activity statistics can represent a single person's contribution. Registry
URLs, member WebIDs, and other direct identifiers are never included, but this
does not make route geometry anonymous or non-identifying. Each route is exposed
in the Dataspace partitions recorded when access was requested. New shared
public-display requests additionally qualify for the shared feed after approval. The
discovery limits apply only to the Environmental Monitoring path and do not
change statistics registry processing.

The marker is a small public JSON document:

```json
{
  "schemaVersion": 1,
  "source": "solid-tours",
  "status": "published",
  "scenarioRunId": "00000000-0000-4000-8000-000000000000",
  "datasetIdentifier": "solid-tours-activity-00000000-0000-4000-8000-000000000000",
  "catalogDatasetUrl": "https://pod.example/catalog/activity#it",
  "distributionUrl": "https://pod.example/hannah/solid-tours/runs/00000000-0000-4000-8000-000000000000/activity.geojson",
  "publishedAt": "2026-08-20T12:00:00.000Z"
}
```

`status: "reset"`, a new run ID, or a missing marker archives the previous
local state and immediately removes its public in-memory result. Reusing an
archived run ID is rejected. The activity resource must not be publicly readable
without authentication; the worker rejects it when an unauthenticated GET
succeeds. It normally contains a schema-3.0 GeoJSON `FeatureCollection`. Its
top-level `properties` are `source: "solid-tours"`, the matching `scenarioRunId`,
`donationScope: "all-completed-activities"`, and an `activityCount` matching
the feature count. Each of its 1 to 100 features has `MultiLineString` geometry
and the Solid Tours activity summary contract. The total collection is limited
to 20,000 coordinate points and the configured byte limit. Schema-2.0 single
`Feature` snapshots remain readable during migration.

Each feature's properties use `activityType` (`walking` or `cycling`),
`completedDate`, and:

```json
{
  "activitySummary": {
    "distanceMeters": 2250,
    "activeMinutes": 30,
    "durationSource": "default-speed",
    "derivationModel": "solid-tours-demo-v1",
    "averagePaceMinutesPerKm": 13.3,
    "estimatedSteps": 3000
  }
}
```

`durationSource` is `osrm`, `gpx`, or `default-speed`. Walking summaries use
pace plus steps; cycling summaries use `averageSpeedKmh`. Active minutes are
rounded to five minutes and estimated walking steps to 100.

The dashboard uses a shared endpoint without a Dataspace filter:

```text
GET /environmental/scenario/shared
```

It returns the same schema-v2 aggregate to every connected Monitoring view.
Only donations covered by a new `publicationScope: "shared"` request and a
successful authenticated read are included. The existing request/approval flow
is retained; its copy explains reading and public display without deployment
details. The request uses `sdm:purpose "completed-route-shared-public-display"`
and `sdm:publicationScope "shared"`. Older Manager builds reject that purpose;
deploy the updated Manager before users approve new requests.

The scope is frozen atomically with the first request in SQLite. Existing
requests migrate to `dataspace`, including pending and already granted requests;
restarts and registry membership changes cannot expand them. To share an old
donation, reset the health data donation in Solid Tours, share it again, and
approve its new Environmental Monitoring request. No existing Pod data or ACL
is changed by the worker upgrade.

The shared feed reads the donor-keyed contributions, not a concatenation of
per-Dataspace results: a donation found in five registries still counts once.
Different genuine activities on the same canonical geometry remain separate
activities, displayed together as one route. Revocation/reset removes results
at the next successful worker poll; an already open dashboard observes that
change on its next hourly refresh or when the page is reloaded.

Browser reads allow the configured `WORKER_ALLOWED_ORIGINS` and exact loopback
hosts (`localhost`, `127.0.0.1`, `[::1]`, with any port). CORS reflects only these
origins and does not enable credentials. Other endpoints retain their existing
origin checks. Like the existing route display, these are public derived data,
not private data protected by CORS; CORS is not authentication. The internal
combined state containing old scoped donations is never exposed by this route.

The legacy endpoint remains compatible and requires an explicit partition:

```bash
GET /environmental/scenario?dataspaceId=test
```

A missing or invalid `dataspaceId` returns `400`; an unknown configured
partition returns `404`. Neither case returns the combined cross-registry state.
For a valid partition, the schema-v2 response exposes `routes: null` unless its
status is `ready`. The default and minimum configuration publishes a route from
one distinct WebID and applies that same minimum independently to walking and
cycling details. Route-level contributor, activity, and distance aggregates
include every contribution once the route minimum is met; a walking or cycling
detail remains `null` until that activity type independently meets the configured
minimum. Matching routes are grouped by a SHA-256 key over coordinates rounded
to five decimals, with adjacent duplicates removed and direction plus segment
order canonicalised. Walking pace and cycling speed are aggregated separately.
Completion dates, Pod URLs, WebIDs, run IDs, request IDs, raw properties, and
internal errors are never returned. With one contributor, the published geometry
and statistics can nevertheless be linked to that person through outside
knowledge; the response is de-identified, not anonymous. Responses use
`Cache-Control: no-store`. Raw activity data and sanitized output are not stored
in SQLite; only request and access status are durable.

## Anonymous usage statistics

The optional statistics scheduler reuses the worker's existing service identity.
It never writes statistics into the participant SQLite database. Registry,
activity, catalog-quality, and catalog-event aggregates are stored as JSON
resources in a protected Solid Pod subtree.

Enable it with:

```bash
STATISTICS_ENABLED=true
STATISTICS_POD_BASE_URL=https://pod.example/statistics/
STATISTICS_ADMIN_WEBIDS_JSON=["https://pod.example/profile/card#me"]
STATISTICS_HMAC_SECRET=<at-least-32-random-bytes>
STATISTICS_REGISTRIES_JSON=[{"id":"project","label":"Project","url":"https://pod.example/public/registry/"}]
STATISTICS_EVENT_SOURCES_JSON=[{"id":"test","label":"Test","url":"https://pod.example/statistics/events/catalog-instances/test/downloads/"},{"id":"dace","label":"DACE","url":"https://pod.example/statistics/events/catalog-instances/dace/downloads/"}]
STATISTICS_INCLUDE_LEGACY_EVENT_SOURCE=true
STATISTICS_REFRESH_INTERVAL_MINUTES=15
STATISTICS_TIMEZONE=Europe/Berlin
STATISTICS_RETENTION_MONTHS=24
STATISTICS_RAW_EVENT_RETENTION_DAYS=90
STATISTICS_ACTIVITY_RESOURCE_PATH=statistics/activity/activity.ttl
```

`STATISTICS_REGISTRIES_JSON` also accepts URL strings. The scheduler fails
closed when enabled without a Pod URL, registry, admin, complete service
credentials, or a 32-byte HMAC secret.

Activity reads use exactly `STATISTICS_ACTIVITY_RESOURCE_PATH`. The former
`private/solid-dataspace/statistics/activity.ttl` resource is neither imported
nor read automatically.

`STATISTICS_EVENT_SOURCES_JSON` is an optional JSON array of catalog-instance
event leaf containers. Every item requires a unique slug `id` (1-64 letters,
digits, `.`, `_`, or `-`), a display `label`, and an HTTPS `url`. URLs must use
the exact central-Pod layout
`<STATISTICS_POD_BASE_URL>/events/catalog-instances/<id>/downloads/`; other
origins, Pod subtrees, and ID/path mismatches are rejected. The worker creates
all missing parent containers, creates the configured leaf, and reconciles its ACL:
the worker WebID receives Read, Append, Write, and Control (including defaults),
while `acl:AuthenticatedAgent` receives Append on the leaf only.

For every configured non-Legacy download source, the worker also derives the
canonical sibling
`<STATISTICS_POD_BASE_URL>/events/catalog-instances/<id>/survey-responses/`.
It creates the missing containers and applies the same worker-full-access plus
authenticated-append-only leaf ACL. The Legacy download drain never produces a
survey container, and no additional worker environment variable is required.
Non-canonical source paths fail closed during configuration validation.

The survey contract stores one anonymous Turtle event per answered question.
Supported `questionId` values are `system_comprehensibility` and
`dataset_findability`; `surveyVersion` is `catalog-usability-v1`, `rating` is an
integer from 1 through 5, and `catalogSurface` is `embedded` or `standalone`.
Each event also has a UUID `eventId` and an `occurredAt` timestamp. Ratings 4
and 5 count as positive. The two questions have independent response counts
and therefore independent denominators. WebIDs, dataset URLs, user agents, and
free text are not part of this event contract. These counters measure answers,
not reliably unique people across browsers or devices. The RDF payload is
identity-free, but the authenticated write can still be represented in the
Solid server's operational access logs.

For backwards compatibility, an absent source list reads
`events/downloads/`. With an explicit list, that legacy source is included by
default as well, so old catalog clients keep working during migration. Set
`STATISTICS_INCLUDE_LEGACY_EVENT_SOURCE=false` only after all writers use their
instance-specific container. The worker then removes authenticated append from
an existing legacy leaf without recreating a missing one. An existing legacy
leaf remains a read-only drain source so unprocessed events and retention state
are not abandoned. Duplicate source IDs or URLs are rejected.

The Pod layout is:

```text
statistics/
  activity/activity.ttl      # Manager heartbeat branch
  events/downloads/          # authenticated append, worker read/write
  events/catalog-instances/
    test/downloads/          # one authenticated-append leaf per catalog instance
    test/survey-responses/   # anonymous per-question survey events
    dace/downloads/
    dace/survey-responses/
  snapshots/current.json     # configured admins read
  snapshots/months/*.json    # aggregate-only history, no member IDs
  state/aggregation.json     # worker only
```

Configured admins have full access only to the dedicated `activity/` branch and
read access to snapshots. The `statistics/` root itself, raw events, and
aggregation state remain accessible only to the worker. ACLs are reconciled on
every successful run, so removed admins lose their activity and snapshot
access. Raw event resources are pruned after the configured raw retention period (90 days
by default), but their URL-free event-ID tombstones remain until the matching
aggregate month leaves the aggregate retention window (24 months by default).
This keeps retained totals idempotent if an old event resource is replayed.
Cleanup runs only after state and snapshots have been committed.

Snapshot and aggregation state schema version 4 keeps the global
`downloads.total`, `downloads.byType`, `downloads.datasets`, and
`downloads.monthly` fields plus `downloads.byCatalogInstance`, an array of
`{id,label,total,byType,datasets,monthly}` entries. Event IDs are deduplicated
globally across all source containers. The aggregation state stores a SHA-256
payload fingerprint, the primary `sourceId`, and all `{sourceId,url}` locations
for every processed ID. Reusing an ID with different event payload is reported
as a partial conflict and never increments a total twice.
Only `dataset_download` and `semantic_model_download` contribute to these
counters. Retired `dataset_access` events are ignored without producing a
partial error and retained only as URL-cleanup tombstones until normal raw-event
retention removes their resources.

Version 4 adds `survey.version` and the independent
`survey.questions.system_comprehensibility` and
`survey.questions.dataset_findability` aggregates. Each question exposes
`responseCount`, `positiveCount`, `positiveRate`, the `ratings` distribution,
`monthly`, and `byCatalogInstance` (including per-instance monthly values).
Version-3 state and retained monthly snapshots migrate to empty survey
aggregates without changing existing download, activity, or catalog metrics.
Survey UUIDs are deduplicated independently from download UUIDs. Survey raw
events and malformed survey resources use the same retention and safe cleanup
rules as download events.

### One-time removal of the former `statistics-local/` container

The legacy container is deliberately never removed during normal worker startup.
After deploying this worker version, use the already configured worker OIDC
service identity to inspect the exact deletion plan first:

```bash
cd /srv/solid-data-connection-sync-worker
docker compose exec solid-data-connection-sync-worker \
  npm run statistics:cleanup-legacy
```

The command is a dry run by default. It refuses to operate unless
`STATISTICS_POD_BASE_URL` is exactly
`https://solid-community-server.tmdt.info/solidtestpod/statistics/`, recursively
validates that every listed child is a direct descendant on the same origin,
rejects redirects and never accepts a target argument. Review the complete
bottom-up plan, then execute it with the exact legacy URL as confirmation:

```bash
docker compose exec solid-data-connection-sync-worker \
  node scripts/cleanup-legacy-statistics.js \
  --execute \
  --confirm=https://solid-community-server.tmdt.info/solidtestpod/statistics-local/
```

The cleanup does not delete WebACL or ACP access-control resources directly.
They are auxiliary resources and the Solid server removes them together with
their controlled resource. An unexpected `.acl` or `.acr` entry aborts the
operation before the first deletion. If a later deletion fails, correct the
reported permission or concurrent-write problem and rerun the same command;
already missing entries are handled idempotently.

Older state is migrated while loading: historic global download buckets and
raw-event URLs are attributed to the `legacy` source, and retired access-click
counts are removed from totals at every aggregate level. Retention is
source-aware. Raw or malformed resources are removed only when that exact
source was listed successfully in the current run; an unavailable source is
left untouched and does not stop aggregation of the other instances.

Statistics service fetches accept HTTPS targets only, reject credentials,
local/internal host names, and private or reserved IP literals, and do not
follow redirects. Deployments should additionally enforce DNS resolution or an
egress allowlist to protect against DNS rebinding at the network boundary.
