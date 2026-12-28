# Wattwise

A self-hosted Tesla companion: live status, drive history, an every-route map, charging
costs, battery health and push notifications. Built to run for one household on Firebase
for a few dollars a month.

- **Web app** (`web/`): Vite, React and TypeScript, installable as a PWA.
- **Server** (`functions/`): Cloud Functions that link a Tesla account, poll the Fleet API
  on an adaptive schedule, record drives and charges, and send Web Push notifications.
- **Importer** (`scripts/import/`): loads Teslascope CSV exports into Firestore.

The data model and the contract between the three parts are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Develop

Node 24 (`nvm use`).

```sh
npm ci --prefix web && npm run dev --prefix web        # http://localhost:5173
npm ci --prefix functions && npm test --prefix functions
```

## Deploy

Every push to `main` builds, tests and deploys hosting, Firestore rules and functions
through GitHub Actions, using keyless Workload Identity Federation (no stored keys).

## Secrets

Nothing sensitive lives in this repository. Tesla credentials, the Tesla command key and
the Web Push private key are in Google Secret Manager. Vehicle data stays in Firestore,
readable only by signed-in household members.
