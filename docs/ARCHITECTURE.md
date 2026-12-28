# Wattwise architecture and data contract

Self-hosted Tesla companion for one household. Firebase project `wattwise-tesla-4821`.
Site: https://wattwise-tesla-4821.web.app

This file is the contract between the web app, Cloud Functions and the importer.
Change it in the same commit as any code that changes a shape described here.

## Layout

| Path | What | Notes |
|---|---|---|
| `web/` | Vite + React + TypeScript PWA | builds to `web/dist`, served by Firebase Hosting |
| `functions/` | Cloud Functions v2, TypeScript, Node 22, region `us-central1` | builds to `functions/lib` |
| `scripts/import/` | Teslascope CSV importer (Node + firebase-admin) | reads `imports/teslascope/<vehicle>/<year>/*.csv` (gitignored) |
| `firebase.json`, `firestore.rules`, `firestore.indexes.json`, `.github/` | owned by the integrator | report needed indexes, do not edit |

Node 24 locally (`.nvmrc`). Public repo: never commit VINs, phone numbers, coordinates, tokens, keys or anything under `imports/` or `keys/`.

## Access model

Phone sign-in (Firebase Auth). One household, so every member sees every vehicle.

- `config/access` `{ ownerUid: string, memberUids: string[] }`. Written only by the server.
  The first user to call the `claimAccess` callable becomes owner. Later callers get
  `{ allowed: false }` unless their uid is in `memberUids`.
- Rules: members read everything listed below as member-readable. Clients write only
  their own `users/{uid}` tree and `places`. Everything else is written by the Admin SDK.

## Firestore

Timestamps are Firestore `Timestamp`. Distances are miles, temperatures are Celsius,
energy is kWh, power is kW, pressure is bar. The web app converts for display.
`day` = `YYYY-MM-DD`, `month` = `YYYY-MM`, `year` = number, all in the household
timezone (`config/app.timezone`, default `America/Boise`).

### `config/app` (member-readable)
`{ timezone: string, homeRatePerKwh?: number, currency: 'USD' }`

### `users/{uid}` (owner of the doc reads and writes)
```ts
{
  phone: string, createdAt: Timestamp,
  settings: {
    units: { distance: 'mi' | 'km', temperature: 'F' | 'C' },
    defaultVin?: string,
    comparison: { mpg: number, gasPricePerGal: number, gridKgPerKwh: number, chargeLossPct: number },   // defaults 27.2, 3.32, 0.348, 10; see STATS.md
    notifications: {
      enabled: boolean,                       // master switch
      chargeComplete: boolean,
      chargeStarted: boolean,
      chargeInterrupted: boolean,
      lowBattery: { enabled: boolean, thresholdPct: number },        // parked and unplugged below threshold
      pluginReminder: { enabled: boolean, thresholdPct: number, hour: number }, // at `hour` local, home-ish and unplugged
      driveSummary: boolean,
      leftUnlocked: { enabled: boolean, minutes: number },
      leftOpen: { enabled: boolean, minutes: number },                // door, window, trunk
      sentryOffAway: boolean,
      softwareUpdate: boolean,
      tirePressure: { enabled: boolean, lowBar: number },
      weeklySummary: boolean,
      monthlyCost: boolean,                   // warn when running cost passes budgetUsd
      quietHours: { enabled: boolean, startHour: number, endHour: number }
    },
    budgetUsd: number                         // default 4
  }
}
```
Missing keys mean the default. Defaults live in one exported constant on each side
(`DEFAULT_SETTINGS`), with identical values: everything on except `chargeStarted`,
`driveSummary` and `sentryOffAway`; `lowBattery` 20; `pluginReminder` 30 at hour 21;
`leftUnlocked` 10 min; `leftOpen` 10 min; `tirePressure.lowBar` 2.6; quiet hours off, 22 to 7.

### `users/{uid}/pushSubscriptions/{id}` (owner of the doc reads and writes)
Standard Web Push, not FCM. `id` = SHA-256 hex of the endpoint.
`{ endpoint: string, keys: { p256dh: string, auth: string }, userAgent: string, createdAt: Timestamp, lastSuccessAt?: Timestamp }`
VAPID public key: `BPvJk8KeNS5ODlcR4U0geZlRUytaACIlfTIdpKP46JJi9ywYNWl_XlNrUCKEjDrjq8PZl7xyKjW55kjQmnpCpp4`
VAPID private key: secret `VAPID_PRIVATE_KEY`. Subject: `https://wattwise-tesla-4821.web.app`.
Push payload JSON: `{ title, body, tag, url }`. The service worker shows it and opens `url` on click.

### `users/{uid}/notifications/{id}` (owner reads; server writes)
In-app history of what was sent. `{ type, title, body, url, vin?, sentAt: Timestamp }`

### `private/**` (server only)
- `private/teslaAuth` `{ accessToken, refreshToken, expiresAt: Timestamp, scopes: string[], linkedByUid, linkedAt }`
- `private/oauthState_{state}` `{ uid, createdAt, redirectUri }`
- `private/poll_{vin}` poller state machine, shape owned by functions.

### `vehicles/{vin}` (member-readable)
```ts
{
  vin: string, teslaId?: string, name: string,
  model: 'models' | 'model3' | 'modelx' | 'modely' | 'cybertruck' | 'unknown',
  trim?: string, color?: string, year?: number,
  state: 'online' | 'asleep' | 'offline' | 'unknown',      // Tesla connectivity
  activity: 'driving' | 'charging' | 'parked' | 'asleep' | 'unknown',
  activitySince?: Timestamp,
  linked: boolean,                // false = history only (imported, not in the Tesla account)
  sold?: boolean,                 // true = no longer owned: history only, never polled, no notifications,
                                  // never the default vehicle; the app labels it "Sold" with its last data date
  live?: {
    updatedAt: Timestamp,
    batteryLevel: number, usableBatteryLevel?: number,
    ratedRangeMi: number, estRangeMi?: number, chargeLimitSoc?: number,
    chargingState?: string,       // Tesla: Disconnected | Stopped | Charging | Complete | NoPower
    pluggedIn?: boolean, chargerPowerKw?: number, chargeRateMph?: number,
    energyAddedKwh?: number, minutesToFull?: number, fastChargerType?: string,
    insideTempC?: number, outsideTempC?: number, isClimateOn?: boolean,
    locked?: boolean, sentryMode?: boolean, doorsOpen?: boolean, windowsOpen?: boolean, trunkOpen?: boolean,
    odometerMi?: number, softwareVersion?: string,
    softwareUpdate?: { status: string, version?: string },
    tpmsBar?: { fl?: number, fr?: number, rl?: number, rr?: number },
    lat?: number, lng?: number, heading?: number, speedMph?: number, shiftState?: string | null
  },
  totals: { driveCount: number, distanceMi: number, chargeCount: number, energyAddedKwh: number, cost: number,
            firstAt?: Timestamp, lastAt?: Timestamp },
  range100: { firstMi?: number, firstMonth?: string, latestMi?: number, latestMonth?: string }
}
```

### `vehicles/{vin}/drives/{id}` (member-readable)
```ts
{
  startAt: Timestamp, endAt: Timestamp, durationS: number, distanceMi: number,
  day: string, month: string, year: number,
  startBattery: number, endBattery: number, startRangeMi?: number, endRangeMi?: number,
  efficiencyPct?: number,            // distance / rated range used * 100
  avgSpeedMph?: number, maxSpeedMph?: number,
  outsideTempC?: number, insideTempC?: number,
  startOdometerMi?: number, endOdometerMi?: number,
  startLat?: number, startLng?: number, endLat?: number, endLng?: number,
  startPlace?: string, endPlace?: string,   // names from `places`, filled when matched
  polyline?: string,                 // Google encoded polyline, precision 5, simplified (about 5 m tolerance)
  series?: { t: number[], speed: number[], battery: number[], power?: number[] }, // t = seconds from startAt, at most 240 points
  source: 'teslascope' | 'live', sourceId?: string,
  partial?: true                     // live only: the start or end was not observed
}
```
Imported drive ids are `ts_<teslascope id>`. Live ids are `<startAt epoch seconds>`.

### `vehicles/{vin}/charges/{id}` (member-readable)
```ts
{
  startAt: Timestamp, endAt: Timestamp, durationS: number,
  day: string, month: string, year: number,
  startBattery: number, endBattery: number, startRangeMi?: number, endRangeMi?: number,
  energyAddedKwh: number, chargeLimitSoc?: number,
  type: 'ac' | 'dc', fastChargerType?: string, maxPowerKw?: number,
  cost?: number, currency?: string, costSource?: 'teslascope' | 'rate' | 'manual' | 'tesla',  // 'tesla' = billed total from Tesla's charging history
  teslaSessionId?: string, billedKwh?: number,          // set with costSource 'tesla'
  lat?: number, lng?: number, place?: string, odometerMi?: number,
  series?: { t: number[], power: number[], battery: number[] },   // at most 240 points
  source: 'teslascope' | 'live' | 'tesla', sourceId?: string
}
```
A charge with `source: 'tesla'` was rebuilt from a Tesla bill because nothing recorded it. It has
time, site, cost and energy (billed kWh / 1.05), but no battery levels, range or series.

### `vehicles/{vin}/monthly/{YYYY-MM}` (member-readable)
Pre-aggregated so charts never read every drive. The importer writes them for history;
functions keep the current month up to date as drives and charges finish.
```ts
{
  month: string, year: number,
  driveCount: number, distanceMi: number, driveDurationS: number, ratedMiUsed: number,
  chargeCount: number, energyAddedKwh: number, cost: number,
  ac: { count: number, kwh: number, cost: number }, dc: { count: number, kwh: number, cost: number },
  range100Mi?: number, range100Samples: number   // mean of endRangeMi / endBattery * 100 over charges ending at 80%+
}
```

### `vehicles/{vin}/routeBundles/{YYYY-MM}` (member-readable)
All routes of one month in one document for the map. Polylines here are simplified
harder (about 40 m tolerance). If a month would pass 900 KB, split into `YYYY-MM_2`, and so on.
`{ month: string, year: number, routes: { id: string, p: string, mi: number, est?: true }[] }`

`{YYYY-MM}_est` documents hold estimated road routes between consecutive Supercharger stops that
have no recorded drive between them (`est: true`, ids start `est_`, no matching drive document).
They are for the map only and are not counted in any distance or drive total. The month's
`monthly` document carries `estRouteCount` and `estRouteMi`.

### `places/{id}` (members read and write)
`{ name: string, lat: number, lng: number, radiusM: number, ratePerKwh?: number, isHome?: boolean }`

### `usage/{YYYY-MM}` (member-readable; server writes)
Running-cost meter.
`{ month, teslaDataRequests: number, teslaWakes: number, teslaCommands: number, teslaListRequests: number, estTeslaUsd: number, days: { [day: string]: { data: number, wakes: number, list: number } } }`
Also `throttled: boolean`, `throttleLevel: 0 | 1 | 2 | 3`, `creditUsd: number`, `updatedAt`. The list counters include every
free request (vehicle list and cached probes). The poller slows down as the month's estimate nears Tesla's credit
and stops paid requests before passing it.

## Callable functions (v2 `onCall`, region `us-central1`)

Every callable except `claimAccess` rejects non-members with `permission-denied`.

| Name | In | Out |
|---|---|---|
| `claimAccess` | `{}` | `{ allowed: boolean, role?: 'owner' \| 'member' }`; also creates `users/{uid}` if missing |
| `teslaAuthUrl` | `{ redirectUri: string }` | `{ url: string }` |
| `teslaExchange` | `{ code: string, state: string }` | `{ ok: true, vehicles: { vin: string, name: string }[] }` |
| `teslaStatus` | `{}` | `{ linked: boolean, linkedAt?: number, partnerRegistered: boolean, needsRelink?: boolean }` |
| `teslaUnlink` | `{}` | `{ ok: true }` |
| `refreshVehicle` | `{ vin: string, wake?: boolean }` | `{ ok: boolean, state: string }` |
| `sendTestPush` | `{}` | `{ sent: number }` |

Allowed redirect URIs: `https://wattwise-tesla-4821.web.app/auth/tesla/callback` and
`http://localhost:5173/auth/tesla/callback`.

## Tesla

Fleet API, North America: `https://fleet-api.prd.na.vn.cloud.tesla.com`.
Secrets: `TESLA_CLIENT_ID`, `TESLA_CLIENT_SECRET`, `TESLA_PRIVATE_KEY` (EC P-256 PEM).
The matching public key is served at `/.well-known/appspecific/com.tesla.3p.public-key.pem`.
Scopes: `openid offline_access vehicle_device_data vehicle_location vehicle_cmds vehicle_charging_cmds`.

Version 1 is read-only plus wake. Vehicle commands need Tesla's signed command protocol
and a paired virtual key, which is a later phase, so the app shows state and does not send commands.

## Web

Dark instrument-cluster look. Tokens: ground `#0C0D0F`, surface `#16181B`, line `#262A2F`,
text `#F3F1EA`, muted `#A3A8B0`, accent lime `#C8F135` (driving, healthy), blue `#6FB1FF` (charging),
amber `#FFB454` (warnings). Space Grotesk for numerals and headings, Inter for text, tabular numerals.
Design mockups: the six `*.dc.html` files in the design folder named in each builder's brief.
