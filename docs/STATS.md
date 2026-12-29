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
  constant and set `kSource: 'default'`. Only charges that added 3 rated miles and 1 kWh or
  more are used, and the most common value must occur at least 3 times among 5 or more.
- **Net consumption** (Wh/mi) = `sum(ratedMiUsed) * k / sum(distanceMi)`. Always sum over sum,
  never a mean of per-drive ratios. Drives with under 0.1 rated mile used are left out, and
  so are drives with no distance or an impossible average speed. A charge logged inside a
  drive (an imported "drive" can span a fast-charge stop) has its added range counted back
  into that drive's use, so `totals.ratedMiUsed` can exceed the sum in the `monthly` docs.
- **Gross consumption** includes losses while parked: rated range lost between consecutive
  events, times `k`, over odometer distance (net use plus every parked loss, over the miles
  the odometer moved; stretches where the odometer jumped without a logged drive are left out).
- **Capacity** (kWh) at the end of a charge = `endRangeMi / endBattery * 100 * k / 1000`,
  using only charges that end at 50% or higher. "New" is the highest fortnightly median seen.
- **Parked loss (phantom drain)**: each gap from the end of one event to the start of the
  next, kept when it lasts 6 hours or more (and at most 30 days, beyond which it is a hole in
  the data), the odometer moved under 0.6 mi, the car is within 300 m of where it stopped,
  and range did not rise. Average W = `ratedMiLost * k / hours`.
- **Top-ups** (charges under 1 kWh) count in `totals` and `cycles` but are left out of
  `patterns.chargeStarts`, everything under `charging` except `cycles`, and a trip's
  `chargeCount` and `chargeDurationS`.
- **Costs** come from the charge documents. Once a night Tesla's charging history is read and
  each fast charge it bills gets `cost` = the billed total, `costSource: 'tesla'`,
  `teslaSessionId` and `billedKwh`; a cost entered by hand (`costSource: 'manual'`) is never
  replaced. The month's and the vehicle's cost totals move by the difference.
- **Sessions known only from a bill** (`source: 'tesla'`) have energy, cost, place and usually a
  position, but no battery level, range, power or series. They count in energy, cost, cycles, top
  places, patterns and visited regions, and are skipped by `k`, capacity, the level histograms, the
  DC curve, `acPowerHist`, `chargeDays` and the charge records that need power. A drive with such a
  session inside it is left out of efficiency (how much it added is unknown), and no parked loss is
  measured across one. Estimated routes (`routeBundles/{YYYY-MM}_est`) are never read: they are not
  drives, distance, cells or regions here.
- Local time everywhere (household timezone). Weekday 0 = Monday.

## `vehicles/{vin}/stats/lifetime` and `vehicles/{vin}/stats/year_{YYYY}`

Same shape; `year_*` covers one calendar year. `calendar` exists only on year docs;
`capacity`, `projection`, `mileage` and `milestones` only on `lifetime`.

```ts
type Bucket = { n: number, mi: number, ratedMi: number, whPerMi?: number, effPct?: number, avgSpeedMph?: number, avgTempC?: number }
type Rec = { value: number, id?: string, at?: Timestamp, day?: string, label?: string }   // id = drive or charge id

{
  scope: 'lifetime' | 'year', year?: number, computedAt: Timestamp,
  v: number,                                            // builder version; a change means recompute
  firstAt?: Timestamp, lastAt?: Timestamp,
  k: number, kSource: 'charges' | 'default',

  totals: {
    driveCount: number, distanceMi: number, driveDurationS: number, ratedMiUsed: number,
    daysDriven: number, daysCovered: number,            // daysCovered = first to last day with a drive (any event when there are no drives)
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
    topSpeedMph?: Rec, bestEfficiencyPct?: Rec, worstEfficiencyPct?: Rec,   // drives of 20 mi or more, no charge inside, at most 300%
    coldestDriveC?: Rec, hottestDriveC?: Rec,
    biggestChargeKwh?: Rec, peakChargeKw?: Rec, longestChargeS?: Rec, lowestBatteryPct?: Rec,
    busiestMonthMi?: Rec, busiestWeekMi?: Rec,          // label = 'YYYY-MM' or ISO week start day
    longestStreakDays?: Rec, longestTripMi?: Rec        // consecutive days driven: `day` = the streak's LAST day, `label` = its first; trip id in `id`
  },

  byTemp: { tempC: number, b: Bucket }[],               // lower bound of each 5 C bucket of outside temp; empty buckets are omitted
  bySpeed: { mph: number, b: Bucket }[],                // lower bound of each 10 mph bucket of a drive's average speed
  byMonth: { month: string, b: Bucket, mi: number, drives: number, kwh: number, cost: number, chargeCount: number }[],
                                                        // b = drives that count toward efficiency; mi and drives = every drive
  byWeek?: { week: string, mi: number, drives: number, kwh: number, cost: number }[],  // year docs only; week = Monday's day
  speedHist: { mph: number, seconds: number }[],        // time at speed, 5 mph bins, from drive series
  driveLengthHist: { mi: number, n: number }[],         // lower bounds 0,1,2,5,10,20,50,100,200

  patterns: {
    driveStarts: number[],                              // flat list of 168 counts, index = weekday * 24 + hour, weekday 0 = Monday (Firestore has no nested arrays)
    chargeStarts: number[],                             // same layout; top-ups excluded
    driveMiByWeekday: number[],                         // length 7
    offPeakChargeKwhPct?: number                        // share of AC kWh started 22:00-06:00
  },

  charging: {
    startSocHist: number[], endSocHist: number[],       // 20 buckets of 5%, session counts (top-ups excluded)
    chargeDays: number,                                 // days on which a session ended at a known level: the denominator for daysEndedAbove90
    daysEndedAbove90: number, sessionsToFull: number,   // days with a charge ending above 90%; sessions ending at 99% or more
    dcCurve: { soc: number, medianKw: number, p90Kw: number, n: number }[],   // per 5% of battery
    acPowerHist: { kw: number, n: number }[],           // session max power, lower bounds 0,2,4,8,12,16
    topPlaces: { name: string, count: number, kwh: number, cost?: number, type: 'ac' | 'dc' | 'mixed' }[],  // up to 10; an unnamed spot is labelled by region, e.g. "DC fast charging, Oregon"
    costPerKwh?: { ac?: number, dc?: number, all?: number },
    cycles?: number                                     // energy added / capacity when new
  },

  drain: {
    gaps: number, hours: number, ratedMiLost: number, kwhLost: number,
    avgW?: number, miPerDay?: number, pctPerDay?: number,
    byMonth: { month: string, gaps: number, hours: number, ratedMiLost: number, avgW?: number }[]
  },

  visited: {
    regions: { code: string, name: string, country: string, drives: number, firstDay: string, lastDay: string }[],  // US states, Canadian provinces, Mexican states; code is ISO 3166-2 ("US-ID"), country is "US" | "CA" | "MX";
                                                        // from drive routes and charge locations: `drives` is 0 where only a charge is known
    countries: string[],
    farthestFromHomeMi?: number
  },
  destinations: { name?: string, visits: number, lastDay: string, region?: string }[],   // up to 10 clusters of drive end points; no coordinates; region is a code as above

  calendar?: { [day: string]: { mi: number, n: number, kwh?: number, cost?: number, s?: number } },   // year docs only

  capacity?: {                                          // lifetime only
    newKwh: number, nowKwh: number, degradationPct: number, lowPct: number, highPct: number,   // band from the spread of recent readings
    series: { day: string, kwh: number, rangeMi: number, odometerMi?: number, n: number }[]     // fortnightly medians
  },
  projection?: { method: string, perYearPct: number, at: { odometerMi: number, pct: number, lowPct: number, highPct: number }[] },
                                                        // pct = capacity LOST (same sense as degradationPct) at the next four 25,000 mi marks;
                                                        // method 'linear-after-20k' (fit after the early steep drop) or 'linear-all'
  mileage?: { perDay30: number, perDay365: number, projectedYearMi: number, series: { month: string, odometerMi: number }[] },
  milestones?: { key: string, label: string, day: string }[]   // e.g. every 10,000 mi, each MWh charged, 100th DC session, first drive in a new region
                                                        // keys: odo_N, mwh_N, dc_N, drives_N, region_<code>
}
```

## `vehicles/{vin}/stats/trips`

Road trips: the car went 75 miles or more from home, or stayed away overnight at least 20 miles
from home, until it came back. Home is the place flagged `isHome`, else the most common overnight
parking spot; because a household moves, home is worked out over time (the spot where the car
spent most nights in the surrounding weeks), and a trip that ends at a new home is titled
"Idaho to Washington, 2 days". A trip still under way at the end of the data is included.
`{ computedAt, trips: { id: string, startDay: string, endDay: string, days: number, distanceMi: number, driveCount: number, driveDurationS: number, chargeCount: number, kwh: number, cost?: number, chargeDurationS: number, effPct?: number, farthestMi: number, regions: string[], title: string, startAt: Timestamp, endAt: Timestamp, firstDriveId: string, lastDriveId: string, firstChargeId?: string, lastChargeId?: string, path?: string }[] }`

`path` is the whole trip as one encoded polyline (precision 5), simplified to at most about 120 points, for the small maps in the Trips list.
Newest first, at most 200. `id` is the first drive's start in epoch seconds. `regions` holds region
codes (as in `visited.regions`) in the order entered. `title` is generated from regions, e.g.
"Oregon and Washington, 4 days". `chargeCount` and `chargeDurationS` leave out top-ups; `kwh` and
`cost` include everything. `startAt` is the start of the first drive and `endAt` the end of the last;
`firstChargeId` and `lastChargeId` are the first and last charge between them (absent when none).
The client loads the trip's drives by `startAt` range for the map.

## `vehicles/{vin}/stats/drain`

`{ computedAt, gaps: { startAt: Timestamp, endAt: Timestamp, hours: number, startPct: number, endPct: number, ratedMiLost: number, avgW: number, place?: string, asleepPct?: number, sentry?: boolean }[] }`
The most recent 200 parked gaps, newest first. `asleepPct` and `sentry` only once live history exists
(they are filled from the `daily` documents of the last 14 days and kept on later runs).

## Live history (recorded by the poller from now on)

- `vehicles/{vin}/software/{version}` `{ version: string, firstSeenAt: Timestamp, lastSeenAt: Timestamp }`
  `version` is the release without the build hash ("2025.20.3"). `lastSeenAt` moves once a day and
  when the next version arrives, not on every sample.
- `vehicles/{vin}/daily/{YYYY-MM-DD}`: one document per day.
  ```ts
  {
    day: string,
    states: { s: 'online' | 'asleep' | 'offline' | 'driving' | 'charging', from: number, to: number }[],   // minutes from local midnight
    asleepMin: number, onlineMin: number, offlineMin: number, drivingMin: number, chargingMin: number,
    samples: { m: number, soc: number, rangeMi?: number, usableSoc?: number, inC?: number, outC?: number,
               tpms?: [number, number, number, number], sentry?: boolean, climate?: boolean }[],   // m = minute of day; at most ~200 per day
    paidRequests: number, wakes: number          // this app's own polling footprint that day
  }
  ```
  Today's document is rewritten when the state changes, every 20 minutes while the car is awake and
  hourly while it sleeps, so its last interval can trail the clock by that much; `vehicles/{vin}`
  stays the source for "right now". Minutes with no known state are simply not covered.

## Settings added (in `users/{uid}.settings`)

`comparison: { mpg: number, gasPricePerGal: number, gridKgPerKwh: number, chargeLossPct: number }`
Defaults 27.2, 3.32, 0.348, 10. Savings and CO2 are computed on the client from totals:
gas cost avoided = `miles / mpg * price`; savings = that minus charging cost (only where cost is known);
CO2 avoided = `miles / mpg * 8.887 - kWh * (1 + chargeLossPct / 100) * gridKgPerKwh` (kg).
