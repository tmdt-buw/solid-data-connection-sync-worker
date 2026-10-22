# Public Pod query API, version 1

The existing worker HTTP process exposes GET-only routes at `/public-data/v1`, reachable through `/sync-worker/public-data/v1` on a Dataspace host. It creates no jobs and writes no Pod or database data. Test imports remain independently paused.

- `/openapi.json`: OpenAPI 3.1 documentation.
- `/datasets?registry=...`: queryable, catalog-reachable distributions from members of a configured registry. This lists public metadata, not a guarantee that data files are readable.
- `/services?registry=...`: API descriptions from those same catalogs; external endpoints are never invoked.
- `/datasets/{id}/data?registry=...`: source records, with optional `from`, `to`, `timeField`, `recordsPath`, `field` + `equals`, `fields`, `offset`, `limit`, `revision`, `format`.
- `/datasets/{id}/latest?registry=...`: records sharing the newest timestamp within the requested window.

The dataset identifier is stable for its distribution IRI. `from` is inclusive, `to` exclusive; timestamps require an ISO timezone. Source timestamps may additionally use documented DWD UTC date/hour encodings. Unknown source timestamp fields require an explicit key or JSON Pointer. No units, coordinates or missing values are invented. Records are unchanged unless fields are explicitly selected. JSON root arrays, Solid Sync `entries`, GeoJSON `features`, CSV and NDJSON are supported; other object arrays can be selected using `recordsPath`.

Gzip JSON is decompressed during anonymous reads. Existing known bicycle/UDSP gzip counterparts are preferred with legacy fallback only on 404. Catalog-linked Observation history indexes resolve exact same-directory daily files, preferably gzip, within the requested time window. All selected days must be readable; a missing or denied day fails the whole request. The historical index must itself be a catalog distribution. A current-only distribution does not imply permission to discover sibling history files. For catalog-linked rolling DWD/Sensor.Community archives the default source is the most recently resolved file; these snapshots are not merged or deduplicated implicitly.

Pagination defaults to 100 records, maximum 1000. Later pages require the first response's revision; any source/index change returns 409 and the client must restart. JSON includes source provenance and pagination. CSV and NDJSON expose `X-Data-Revision`, `X-Next-Offset` and `X-Total-Count`. CSV quotes spreadsheet formulas with an apostrophe; use JSON/NDJSON for exact string values.

Limits: two concurrent queries, 45-second deadline, 32 MiB encoded/64 MiB decoded input, 200000 records, 31 indexed history days, 4 MiB output. Narrow fields or time windows when limits are reached. Two bounded parsed indexes may be reused, but metadata and data are always reread anonymously before serving results. No authentication credentials, arbitrary URL parameter, redirects or internal DNS targets are accepted. CORS follows the existing configured origin allowlist. There is no private-data proxy. Metadata registry membership follows the existing short-lived registry cache; file access is rechecked on each query.

The Katalog `Query data` dialog constructs these URLs and can publish a DataService description through the existing Solid login. Data Connection links to the same dialog. No automatically published API records or changes to existing catalog contents are required to use the query API.
