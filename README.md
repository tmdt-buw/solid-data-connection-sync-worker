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

Participant registration:

```bash
POST /participants
```
