# Solid Data Connection Sync Worker

Central background worker for Solid Dataspace data connections.

The worker runs independently from the browser. It reads Home Assistant and
Custom API connection settings from each participant's Solid Pod and writes
selected data snapshots back to the configured Pod document every five minutes.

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

Health endpoint:

```bash
GET /health
```

Participant registration:

```bash
POST /participants
```
