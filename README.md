# Wattwise

A self-hosted Tesla companion: live status, drive history, an every-route map, charging
costs, battery health and push notifications. Built to run for one household on Firebase
for a few dollars a month.

- **Web app** (`web/`): Vite, React and TypeScript, installable as a PWA.
- **Server** (`functions/`): Cloud Functions that link a Tesla account, poll the Fleet API
  on an adaptive schedule, record drives and charges, send Web Push notifications, and serve a
  read-only MCP server for Claude.
- **Importer** (`scripts/import/`): loads Teslascope CSV exports into Firestore.

The data model and the contract between the three parts are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Use it from Claude

Wattwise includes a read-only [MCP](https://modelcontextprotocol.io) server, so you can ask Claude about your
trips, drives, charging costs and battery health.

1. In Claude, open **Settings**, then **Connectors**, then **Add custom connector**.
2. Enter the URL `https://wattwise-tesla-4821.web.app/api/mcp` (your own site's address followed by `/api/mcp`) and add it.
3. Choose **Connect**. A Wattwise page opens: sign in with the phone number you use in the app and choose **Allow**.

Only members of the household can approve a connection, and a connection can only read: it cannot wake a car, send
a command or change anything. Remove the connector in Claude to disconnect. In Claude Code:
`claude mcp add --transport http wattwise https://wattwise-tesla-4821.web.app/api/mcp`.
Endpoints, the authorization model and the tool list are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#mcp-server).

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
