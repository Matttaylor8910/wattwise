# Wattwise insights: stats contract

Extends [ARCHITECTURE.md](ARCHITECTURE.md). Everything here is derived data, computed on the
server from `drives` and `charges` (and, for the live sections, from poll samples) and stored
pre-aggregated so every insights screen opens with one or two document reads.

All documents are member-readable and server-written. Units as in ARCHITECTURE.md (miles,
Celsius, kWh, kW, bar). Any field may be absent when there is not enough data; clients must
treat every field as optional. Every bucketed figure carries its sample size so thin buckets
can be greyed out.

## How it is computed

- A pure builder (`functions/src/stats/`) turns a vehicle's drives and charges into the
  documents below. It runs nightly (about 03:00 household time) for vehicles that are not
  `sold`, and on demand from a script for backfills. Sold vehicles are computed once.
- **Rated efficiency factor `k`** (Wh per rated mile): for each charge longer than 10 minutes
  that ends at or below 95%, `energyAddedKwh * 1000 / (endRangeMi - startRangeMi)`; take the
  most common value rounded to 3 decimals. If it cannot be derived, fall back to a per-model
  constant and set `kSource: 'default'`.
- **Net consumption** (Wh/mi) = `sum(ratedMiUsed) * k / sum(distanceMi)`. Always sum over sum,
  never a mean of per-drive ratios. Drives with under 0.1 rated mile used are left out.
- **Gross consumption** includes losses while parked: rated range lost between consecutive
  events, times `k`, over odometer distance.
- **Capacity** (kWh) at the end of a charge = `endRangeMi / endBattery * 100 * k / 1000`,
  using only charges that end at 50% or higher. "New" is the highest fortnightly median seen.
- **Parked loss (phantom drain)**: each gap from the end of one event to the start of the
  next, kept when it lasts 6 hours or more, the odometer moved under 0.6 mi, and range did
  not rise. Average W = `ratedMiLost * k / hours`.
- Local time everywhere (household timezone). Weekday 0 = Monday.

## `vehicles/{vin}/stats/lifetime` and `vehicles/{vin}/stats/year_{YYYY}`

Same shape; `year_*` covers one calendar year. `calendar` exists only on year docs;
`capacity`, `projection`, `mileage` and `milestones` only on `lifetime`.

```ts
type Bucket = { n: number, mi: number, ratedMi: number, whPerMi?: number, effPct?: number, avgSpeedMph?: number, avgTempC?: number }
type Rec = { value: number, id?: string, at?: Timestamp, day?: string, label?: string }   // id = drive or charge id

{
  scope: 'lifetime' | 'year', year?: number, computedAt: Timestamp,
  firstAt?: Timestamp, lastAt?: Timestamp,
  k: number, kSource: 'charges' | 'default',

  totals: {
    driveCount: number, distanceMi: number, driveDurationS: number, ratedMiUsed: number,
    daysDriven: number, daysCovered: number,
    chargeCount: number, topUpCount: number,            // topUp = under 1 kWh
    energyAddedKwh: number, chargeDurationS: number,
    cost: number, costKnownKwh: number,                 // kWh on charges that have a cost
    ac: { count: number, kwh: number, cost: number, durationS: number },
    dc: { count: number, kwh: number, cost: number, durationS: number },
    netWhPerMi?: number, grossWhPerMi?: number, effPct?: number,
    odometerMi?: number, odometerDeltaMi?: number,      // logged vs odometer = data coverage
    uniqueCells?: number                                // distinct ~100 m grid cells driven
  },

  records: {                                            // each optional
    longestDriveMi?: Rec, longestDriveDurationS?: Rec, mostMilesInDay?: Rec, mostDrivesInDay?: Rec,
    topSpeedMph?: Rec, bestEfficiencyPct?: Rec, worstEfficiencyPct?: Rec,   // drives of 20 mi or more
    coldestDriveC?: Rec, hottestDriveC?: Rec,
    biggestChargeKwh?: Rec, peakChargeKw?: Rec, longestChargeS?: Rec, lowestBatteryPct?: Rec,
    busiestMonthMi?: Rec, busiestWeekMi?: Rec,          // label = 'YYYY-MM' or ISO week start day
    longestStreakDays?: Rec, longestTripMi?: Rec        // consecutive days driven; trip id in `id`
  },

  byTemp: { tempC: number, b: Bucket }[],               // lower bound of each 5 C bucket of outside temp
  bySpeed: { mph: number, b: Bucket }[],                // lower bound of each 10 mph bucket of a drive's average speed
  byMonth: { month: string, b: Bucket, kwh: number, cost: number, chargeCount: number }[],
  byWeek?: { week: string, mi: number, drives: number, kwh: number, cost: number }[],  // year docs only; week = Monday's day
  speedHist: { mph: number, seconds: number }[],        // time at speed, 5 mph bins, from drive series
  driveLengthHist: { mi: number, n: number }[],         // lower bounds 0,1,2,5,10,20,50,100,200

  patterns: {
    driveStarts: number[][],                            // [weekday 0..6][hour 0..23] counts
    chargeStarts: number[][],
    driveMiByWeekday: number[],                         // length 7
    offPeakChargeKwhPct?: number                        // share of AC kWh started 22:00-06:00
  },

  charging: {
    startSocHist: number[], endSocHist: number[],       // 20 buckets of 5%, session counts (top-ups excluded)
    daysEndedAbove90: number, sessionsToFull: number,
    dcCurve: { soc: number, medianKw: number, p90Kw: number, n: number }[],   // per 5% of battery
    acPowerHist: { kw: number, n: number }[],           // session max power, lower bounds 0,2,4,8,12,16
    topPlaces: { name: string, count: number, kwh: number, cost?: number, type: 'ac' | 'dc' | 'mixed' }[],  // up to 10
    costPerKwh?: { ac?: number, dc?: number, all?: number },
    cycles?: number                                     // energy added / capacity when new
  },

  drain: {
    gaps: number, hours: number, ratedMiLost: number, kwhLost: number,
    avgW?: number, miPerDay?: number, pctPerDay?: number,
    byMonth: { month: string, gaps: number, hours: number, ratedMiLost: number, avgW?: number }[]
  },

  visited: {
    regions: { code: string, name: string, country: string, drives: number, firstDay: string, lastDay: string }[],  // US states, Canadian provinces, etc.
    countries: string[],
    farthestFromHomeMi?: number
  },
  destinations: { name?: string, visits: number, lastDay: string, region?: string }[],   // up to 10 clusters of drive end points; no coordinates

  calendar?: { [day: string]: { mi: number, n: number, kwh?: number, cost?: number, s?: number } },   // year docs only

  capacity?: {                                          // lifetime only
    newKwh: number, nowKwh: number, degradationPct: number, lowPct: number, highPct: number,   // band from the spread of recent readings
    series: { day: string, kwh: number, rangeMi: number, odometerMi?: number, n: number }[]     // fortnightly medians
  },
  projection?: { method: string, perYearPct: number, at: { odometerMi: number, pct: number, lowPct: number, highPct: number }[] },
  mileage?: { perDay30: number, perDay365: number, projectedYearMi: number, series: { month: string, odometerMi: number }[] },
  milestones?: { key: string, label: string, day: string }[]   // e.g. every 10,000 mi, each MWh charged, 100th DC session, first drive in a new region
}
```

## `vehicles/{vin}/stats/trips`

Road trips: the car went 75 miles or more from home, or stayed away overnight, until it came back.
Home is the place flagged `isHome`, else the most common overnight parking spot.
`{ computedAt, trips: { id: string, startDay: string, endDay: string, days: number, distanceMi: number, driveCount: number, driveDurationS: number, chargeCount: number, kwh: number, cost?: number, chargeDurationS: number, effPct?: number, farthestMi: number, regions: string[], title: string, firstDriveId: string, lastDriveId: string }[] }`
Newest first, at most 200. `title` is generated from regions, e.g. "Oregon and Washington, 4 days". The client loads the
trip's drives by `startAt` range for the map.

## `vehicles/{vin}/stats/drain`

`{ computedAt, gaps: { startAt: Timestamp, endAt: Timestamp, hours: number, startPct: number, endPct: number, ratedMiLost: number, avgW: number, place?: string, asleepPct?: number, sentry?: boolean }[] }`
The most recent 200 parked gaps, newest first. `asleepPct` and `sentry` only once live history exists.

## Live history (recorded by the poller from now on)

- `vehicles/{vin}/software/{version}` `{ version: string, firstSeenAt: Timestamp, lastSeenAt: Timestamp }`
- `vehicles/{vin}/daily/{YYYY-MM-DD}`: one document per day.
  ```ts
  {
    day: string,
    states: { s: 'online' | 'asleep' | 'offline' | 'driving' | 'charging', from: number, to: number }[],   // minutes from local midnight
    asleepMin: number, onlineMin: number, drivingMin: number, chargingMin: number,
    samples: { m: number, soc: number, rangeMi?: number, usableSoc?: number, inC?: number, outC?: number,
               tpms?: [number, number, number, number], sentry?: boolean, climate?: boolean }[],   // m = minute of day; at most ~200 per day
    paidRequests: number, wakes: number          // this app's own polling footprint that day
  }
  ```

## Settings added (in `users/{uid}.settings`)

`comparison: { mpg: number, gasPricePerGal: number, gridKgPerKwh: number, chargeLossPct: number }`
Defaults 27.2, 3.32, 0.348, 10. Savings and CO2 are computed on the client from totals:
gas cost avoided = `miles / mpg * price`; savings = that minus charging cost (only where cost is known);
CO2 avoided = `miles / mpg * 8.887 - kWh * (1 + chargeLossPct / 100) * gridKgPerKwh` (kg).
