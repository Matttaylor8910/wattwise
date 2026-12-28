# Look and setup

How a car looks in the app, and what is bolted to it over time. This file is the contract between
the web app, `firestore.rules` and the stats builder for these documents. Everything else about the
data model is in [ARCHITECTURE.md](ARCHITECTURE.md); how figures are worked out is in [STATS.md](STATS.md).

Days are `YYYY-MM-DD` in the household timezone (`config/app.timezone`), like every other day in the app.

## `vehicles/{vin}/prefs/look` (members read and write)

```ts
{
  color: string,              // '#RRGGBB', any color
  colorName?: string,         // 'Stainless steel', 'Satin black'; absent for a custom color. At most 40 characters
  finish: 'gloss' | 'satin',
  updatedAt: Timestamp
}
```

One document per car, shared by the household. When it is absent the app draws the model's factory
default (`factoryLook` in `web/src/lib/look.ts`). Deleting it goes back to that default.

The art is drawn in the app (`web/src/components/CarArt.tsx`): `gloss` gets a crisp highlight and a
hard horizon in the reflection, `satin` a broad soft sheen. No image is stored anywhere.

## `vehicles/{vin}/fitments/{id}` (members read, create, update and delete)

One document per period that something was on the car.

```ts
{
  kind: 'rack' | 'tent' | 'wheels' | 'other',
  name: string,               // 'Mars roof rack', 'Aeroblade tent', 'Winter steelies'. 1 to 60 characters
  style?: string,             // kind 'wheels': the art style, 'stock' | 'allterrain' | 'winter' | 'aero'. At most 24 characters
  fittedOn: string,           // day it went on
  removedOn?: string,         // day it came off; absent = on the car now. Never before fittedOn
  note?: string,              // at most 280 characters
  createdAt: Timestamp,
  createdBy: string           // uid of the member who added it
}
```

- Ids are auto-generated. `kind`, `createdAt` and `createdBy` never change after creation.
- A fitment with no `removedOn` is currently fitted. A period is `[fittedOn, removedOn)`: the day
  something comes off belongs to whatever replaces it.
- **Wheels:** exactly one set is on the car at a time. Fitting a new set closes the open one on the
  same day, in one batch. Periods of kind `wheels` never overlap. A car with no wheel fitment is on
  its stock wheels.
- Rack and tent: at most one open rack and one open tent; the app only offers "fit" when none is open.
  Kind `other` may have several open at once.
- Backdating is allowed. Dates in the future are not.
- Taking something off and putting it back later is two documents with the same name. Stats group
  fitments of one kind by name (case-insensitive), so both count as the same accessory.

The overlap and one-open-set rules are enforced by the app (`web/src/lib/setup.ts`), since security
rules cannot query a collection. The rules enforce types, enum values, lengths, the day format and
`removedOn >= fittedOn` (see below).

## `vehicles/{vin}/stats/setup` (member-readable; server writes)

Built by `functions/src/stats/setup.ts` whenever a fitment is written (see "When it is computed"), and
nightly with the other stats. Until it exists the app says so and shows the fitments alone.

```ts
{
  updatedAt: Timestamp,
  v: number,                  // builder version; a change means recompute
  key: string,                // names the inputs it was built from (fitments, amount of history, timezone, v)
  claim?: { key: string, at: Timestamp },   // a recompute is under way; gone when it finishes. Clients ignore it
  // The car's history cut at every day the setup changed, oldest first.
  periods: [{
    key: string,              // stable id for the period, e.g. its `from` day
    label: string,            // 'Mars roof rack + Aeroblade tent, Winter steelies'; 'No accessories' with nothing fitted
    from: string, to?: string,// days; no `to` = the current period
    fitmentIds: string[],     // every fitment on the car through the period
    mi: number, drives: number,   // every drive of the period; the Wh/mi figures use the drives that count toward efficiency
    netWhPerMi?: number,      // driving consumption over the period (STATS.md)
    tempAdjWhPerMi?: number,  // the same, corrected to the car's usual temperature mix, when there is enough data
    avgTempC?: number,
    enough: boolean           // false = too little driving to compare; the app shows the miles and no verdict
  }],
  // One entry per accessory or wheel set (fitments of a kind sharing a name are one entry; `id` is the latest of them).
  byFitment: [{
    id: string, name: string, kind: string,
    miFitted: number,         // miles driven with it on
    withWhPerMi?: number,     // consumption with it on
    withoutWhPerMi?: number,  // consumption with it off (wheels: on any other set)
    deltaPct?: number,        // (with - without) / without * 100; positive = uses more
    enough: boolean
  }]
}
```

`withWhPerMi`, `withoutWhPerMi` and `deltaPct` use the temperature-adjusted figures when both
sides have them, so a winter wheel set is not blamed for the cold; otherwise all three are the plain
figures. Distances are miles and consumption is Wh per mile; the app converts for display.

### How it is worked out

- **Same drives, same formula as the Efficiency page.** Consumption is net Wh/mi as in
  [STATS.md](STATS.md): `sum(ratedMiUsed) * k / sum(distanceMi)` over the drives that count toward
  efficiency, with the same `k`. One period covering the whole history equals `totals.netWhPerMi` of
  `stats/lifetime`. `mi`, `drives` and `miFitted` count every drive.
- **Days.** A drive belongs to the household-timezone day it started on, and a fitment covers
  `[fittedOn, removedOn)`. A fitment removed on the day it was fitted was never on the car.
- **Periods** are the maximal spans over which the set of fitted items does not change, from the
  first drive (or the first fitment, if earlier) to now. An item is a kind and a case-insensitive
  name, so taking a rack off and refitting it the same day does not start a new period. With no
  fitments at all, `periods` and `byFitment` are empty arrays.
- **`byFitment` is per item; periods carry the combinations.** "With" is every drive on a day the
  item was fitted, "without" is every other drive. A tent on a rack counts toward both items, each
  against the miles without that one item. For wheels, one set is on at a time, so "without" is the
  miles on every other set, including stock wheels nobody logged.
- **`enough`** (constants in `SETUP`, `functions/src/stats/setup.ts`): a side needs at least
  **150 eligible miles over at least 10 eligible drives** (`enoughMi`, `enoughDrives`). A period is one
  side. A rack, tent or other accessory needs both its "with" and its "without" side; a wheel set
  needs only its own, since the app shows wheel sets side by side, and gets `withoutWhPerMi` and
  `deltaPct` only when the other side has enough too. Figures may be present when `enough` is false;
  the app does not show them.
- **Temperature adjustment.** Each side's Wh/mi is worked out per 5 C bucket of outside temperature
  (the buckets of `byTemp`), and both sides are then averaged with the same weights: the car's own
  all-time eligible miles in each bucket. Only buckets where each side drove at least 20 miles
  (`tempBucketMinMi`) are used, and if those buckets hold under half (`tempMinShare` 0.5) of the car's
  miles with a known temperature, there is no adjusted figure. For a period the other side is the
  car's whole history, so `tempAdjWhPerMi` is the period over the buckets it drove enough in.

### When it is computed

- **On every fitment write**: the Firestore trigger `setupOnFitmentWrite` (on
  `vehicles/{vin}/fitments/{id}`) recomputes this one document, for sold vehicles too. It is idempotent
  and cheap to repeat: `key` names the inputs, so a call that finds the document already built from the
  same fitments and history stops after a handful of reads, and of two events for one change (a wheel
  swap is two writes) the second sees the first's `claim` and stops. A claim older than two minutes
  is ignored. A run whose claim was replaced by a later change does not write.
- **Nightly**, for vehicles that are not sold: written with the other stats when there are new
  drives or charges, and otherwise checked against `key` and rebuilt only if it is missing or stale.
- **Backfill**: `npm run stats -- --all --commit` in `functions/` writes it for every vehicle, sold or not.

The app also reads `fitments` directly to mark the days the setup changed on the efficiency-by-month
chart and the range timeline.

## Security rules

Inside `match /vehicles/{vin}` in `firestore.rules`, alongside the read-only `/{sub}/{id}` rule:

- `prefs/look`: a member may create or update it when the car exists and the document has exactly
  `color` (`#` and six hex digits), `finish` (`gloss` or `satin`), `updatedAt` (timestamp) and
  optionally `colorName` (string, 40 or fewer). A member may delete it.
- `fitments/{id}`: a member may create one when the car exists, the fields above have the right
  types, values and lengths, both days match `YYYY-MM-DD`, `removedOn` is not before `fittedOn`, and
  `createdBy` is their own uid. An update must keep `kind`, `createdAt` and `createdBy` and still be
  valid. A member may delete one.
- Every other document under a vehicle, `stats/setup` included, stays server-written.
