# Wattwise

A self-hosted Tesla companion: live status, drive history, an every-route map, charging
costs, battery health and push notifications. Built to run for one household on Firebase
for a few dollars a month.

- **Web app** (`web/`): Vite, React and TypeScript, installable as a PWA.
- **Server** (`functions/`): Cloud Functions that link a Tesla account, poll the Fleet API
  on an adaptive schedule, record drives and charges, send Web Push notifications, send a small set
  of vehicle commands, and serve an MCP server for Claude.
- **Command proxy** (`commands-proxy/`): a private Cloud Run service, built from Tesla's own
  `vehicle-command` Go module, that signs commands with the app's virtual key.
- **Importer** (`scripts/import/`): loads Teslascope CSV exports into Firestore.

The data model and the contract between the three parts are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Use it from Claude

Wattwise includes an [MCP](https://modelcontextprotocol.io) server, so you can ask Claude about your
trips, drives, charging costs and battery health, and, if you allow it, have Claude start the climate or
manage charging.

1. In Claude, open **Settings**, then **Connectors**, then **Add custom connector**.
2. Enter the URL `https://wattwise-tesla-4821.web.app/api/mcp` (your own site's address followed by `/api/mcp`) and add it.
3. Choose **Connect**. A Wattwise page opens: sign in with the phone number you use in the app and choose **Allow**.

Only members of the household can approve a connection. By default a connection can only read: it cannot wake a
car, send a command or change anything. To let it send commands, tick **Also allow sending commands** on that page
(it is never ticked for you). A connection you made earlier stays read-only until you remove it and connect again.
Remove the connector in Claude to disconnect. In Claude Code:
`claude mcp add --transport http wattwise https://wattwise-tesla-4821.web.app/api/mcp`.
Endpoints, the authorization model and the tool list are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#mcp-server).

## Vehicle commands

From the app and, with the box above ticked, from Claude: climate on and off, cabin temperature, max defrost, seat
and steering wheel heat, start and stop charging, charge limit and current, charge port, lock, flash lights, honk,
vent and close windows, Sentry Mode. Wattwise never unlocks a car, opens the trunk, frunk or tonneau, starts it or
drives it; those are refused in the function and again in the service that holds the key.

- The car needs the app's virtual key once: open `https://tesla.com/_ak/<your site's domain>` on the phone with the
  Tesla app. Until then a command answers "key not paired" with that link.
- A sleeping car is never woken unless you ask: a wake costs about 2 cents of Tesla's monthly credit, a command
  about a fifth of a cent. Both count against the same spend cap as polling.
- Every command is recorded in `vehicles/{vin}/commands`: who, what, when and what came of it.
- Each person may send 20 commands in 10 minutes.

The allowlist, the result shapes and the commands to deploy the proxy are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#vehicle-commands).

## Develop

Node 24 (`nvm use`).

```sh
npm ci --prefix web && npm run dev --prefix web        # http://localhost:5173
npm ci --prefix functions && npm test --prefix functions
docker build -t wattwise-commands commands-proxy       # vets and tests the command proxy
```

## Deploy

Every push to `main` builds, tests and deploys hosting, Firestore rules and functions
through GitHub Actions, using keyless Workload Identity Federation (no stored keys).
The command proxy is the exception: it is deployed by hand with `gcloud run deploy`
([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#deploying-the-proxy)).

## Secrets

Nothing sensitive lives in this repository. Tesla credentials, the Tesla command key and
the Web Push private key are in Google Secret Manager. Vehicle data stays in Firestore,
readable only by signed-in household members.
