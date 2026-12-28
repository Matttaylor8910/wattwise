/**
 * Every tunable in one place: Tesla endpoints, the verified price table, the
 * polling cadence and the budget guard.
 */

export const REGION = 'us-central1';
export const SITE_ORIGIN = 'https://wattwise-tesla-4821.web.app';
export const PARTNER_DOMAIN = 'wattwise-tesla-4821.web.app';
export const DEFAULT_TIMEZONE = 'America/Boise';

export const TESLA_API_BASE = 'https://fleet-api.prd.na.vn.cloud.tesla.com';
export const TESLA_AUTHORIZE_URL = 'https://auth.tesla.com/oauth2/v3/authorize';
export const TESLA_TOKEN_URL = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
export const TESLA_SCOPES =
  'openid offline_access vehicle_device_data vehicle_location vehicle_cmds vehicle_charging_cmds';

export const ALLOWED_REDIRECT_URIS: readonly string[] = [
  `${SITE_ORIGIN}/auth/tesla/callback`,
  'http://localhost:5173/auth/tesla/callback',
];

export const VAPID_PUBLIC_KEY =
  'BPvJk8KeNS5ODlcR4U0geZlRUytaACIlfTIdpKP46JJi9ywYNWl_XlNrUCKEjDrjq8PZl7xyKjW55kjQmnpCpp4';
export const VAPID_SUBJECT = SITE_ORIGIN;

/**
 * Tesla Fleet API prices in USD per request, by Tesla's own pricing category.
 *
 * Source: developer.tesla.com home page (500 data requests, 50 wakes, 1,000
 * commands per $1) and the `pricing_category` attached to each endpoint in the
 * API reference:
 *   vehicle_data                 -> device_data  (billed)
 *   wake_up                      -> wakes        (billed)
 *   signed_command               -> commands     (billed)
 *   GET /vehicles, /vehicles/{vin}, vehicle_data_cached,
 *   partner_accounts*            -> none ("This endpoint is not charged.")
 * Every response with a status below 500 counts as billable usage, so a 408
 * from a sleeping car or a 429 costs the same as a success.
 */
export const TESLA_PRICE_USD = {
  data: 1 / 500,
  wake: 1 / 50,
  command: 1 / 1000,
  list: 0,
  cached: 0,
} as const;
export type TeslaRequestKind = keyof typeof TESLA_PRICE_USD;

/** Monthly discount Tesla applies to every developer account. */
export const TESLA_MONTHLY_CREDIT_USD = 10;

/**
 * The billing limit set for the application in Tesla's developer dashboard,
 * in USD beyond the monthly discount. Tesla's default is 0, and an
 * application that passes its limit (or has no payment method) is disabled
 * automatically, which would stop even the free requests. So the guard below
 * always stops short of credit + limit. To allow up to $3.50 of paid overage,
 * raise the limit in Tesla's dashboard first, then change this to match.
 */
export const TESLA_BILLING_LIMIT_USD = 0;

/** The most this service will let the month's Tesla usage reach. Never more than $3.50 past the credit. */
const SPEND_CEILING_USD = TESLA_MONTHLY_CREDIT_USD + Math.min(Math.max(TESLA_BILLING_LIMIT_USD, 0), 3.5);

/**
 * Budget guard. Spend is compared with a straight line from $0 on the 1st to
 * the credit on the last day of the month. Levels (usage.throttleLevel):
 *  1  above the line by more than `paceHeadroomUsd`, or past `slowParkedAtUsd`:
 *     parked and charging intervals are doubled; driving is untouched, because
 *     routes are the thing most worth keeping. usage.throttled becomes true.
 *  2  past `slowDrivingAtUsd`: driving is sampled every two minutes and parked
 *     intervals are quadrupled.
 *  3  at `hardCapUsd`: no automatic paid request for the rest of the month.
 *     Free connectivity checks and the free cached snapshot keep the dashboard
 *     and charge recording alive.
 * With the stock billing limit of 0 the cap is $9.50, inside the $10 credit,
 * so the owner pays nothing; with a raised limit it is at most $13.00, so
 * out-of-pocket cost stays under $4. The margin below the ceiling allows for
 * the meter being an estimate.
 */
export const BUDGET = {
  paceHeadroomUsd: 1.5,
  slowParkedAtUsd: SPEND_CEILING_USD - 1.5,
  slowDrivingAtUsd: SPEND_CEILING_USD - 1.0,
  hardCapUsd: SPEND_CEILING_USD - 0.5,
  /** A manual refresh from the app is still allowed until this much is spent. */
  manualHardCapUsd: SPEND_CEILING_USD - 0.2,
} as const;

/**
 * Polling cadence, in seconds. The scheduler ticks once a minute; each tick
 * makes ONE free request (the vehicle list, which carries every car's
 * online/asleep/offline state) and, for an online car that is not being
 * sampled this minute, one free `vehicle_data_cached` probe. Paid
 * `vehicle_data` requests ($0.002 each) are only made when one of the
 * intervals below is due or a free signal says something changed.
 *
 * Cost per hour of each state at $0.002 a request:
 *   driving, 60 s          -> $0.12  (about $5.40 a month at 1.5 h a day)
 *   DC charging, 120 s     -> $0.06
 *   AC charging, 600 s     -> $0.012 (start/stop come from the free probe)
 *   parked, sleep windows  -> at most 2 requests an hour, usually none
 *
 * Why back off when parked: a `vehicle_data` request resets the car's
 * inactivity timer, so polling an idle car every few minutes keeps it awake
 * and drains the battery. A car needs roughly 15 quiet minutes to fall
 * asleep, so after a short watch phase paid polling stops for a window longer
 * than that. A drive that begins inside a window is noticed by the free probe
 * (door, lock, occupant, charge state or battery changed) or, failing that,
 * by the odometer on the first sample after the window, and is recorded with
 * its start backfilled from the last parked sample.
 */
export const CADENCE = {
  /** Paid sample interval while driving. Halving it doubles the largest cost line. */
  drivingS: 60,
  /** Supercharging changes fast and sessions are short. */
  chargingDcS: 120,
  /** AC charging when the free probe is healthy (it reports power and level between samples). */
  chargingAcS: 600,
  /** AC charging when the probe is unavailable or stale: sample more often to time the end. */
  chargingAcNoProbeS: 300,
  /** While a charge is paused and may resume. */
  chargeStoppedS: 300,
  /** Someone is in or at the car (occupant, unlocked, door open): sample every minute... */
  attentiveS: 60,
  /** ...for this long, then drop to `occupiedS` while they stay. */
  attentiveMaxS: 300,
  occupiedS: 300,
  /** After activity ends: this many samples this far apart, then sleep windows. */
  watchS: 300,
  watchPolls: 1,
  /** Paid silence so the car can sleep; steps up one level each quiet window. */
  sleepWindowsS: [30 * 60, 60 * 60, 120 * 60],
  /** Same, when the free probe is unavailable: shorter, because nothing else can spot a drive starting. */
  sleepWindowsNoProbeS: [20 * 60, 30 * 60],
  /**
   * Probe unavailable AND Sentry Mode on: the car is awake by choice, so there
   * is no sleep to protect and nothing else to notice a drive starting.
   */
  awakeNoProbeS: 10 * 60,
  /** After the probe missed the start of a drive, do not rely on it for this long. */
  probeDistrustS: 7 * 24 * 3600,
  /** Never two paid requests for one car closer together than this. */
  minPaidGapS: 45,
  /** Scheduler jitter allowance: a sample due within this many seconds is taken now. */
  slackS: 10,
  /** Parked this long with the drive open before the drive is closed. */
  driveEndDebounceS: 120,
  /** A stopped charge that resumes within this window is the same session. */
  chargeResumeGraceS: 600,
  /** A drive stays open this long through loss of connectivity (tunnels, dead zones). */
  offlineDriveGraceS: 2 * 3600,
  /** Only a cached snapshot newer than this may start or end a charge. */
  probeFreshS: 5 * 60,
  /** A cached snapshot older than this (while the car is online) means the probe cannot be trusted. */
  probeStaleS: 20 * 60,
  /** Ceiling on paid samples triggered by a change in the free probe, per clock hour. */
  probeTriggersPerHour: 12,
  /** After `probe unsupported` (404/412), try it again this much later. */
  probeRetryS: 24 * 3600,
  /** Default wait after a 429 without Retry-After, and its ceiling. */
  rateLimitDefaultS: 120,
  rateLimitMaxS: 900,
  /** Rewrite `live.updatedAt` at least this often when samples arrive but nothing changed. */
  liveHeartbeatS: 3600,
} as const;

export const LIMITS = {
  /** Samples kept per open drive before the oldest half is thinned. */
  drivePoints: 720,
  chargePoints: 480,
  seriesPoints: 240,
  /** Drives shorter than this with no movement are discarded. */
  phantomDriveMi: 0.1,
  phantomChargeKwh: 0.1,
  /** Odometer jump between two parked samples that means a drive was missed entirely. */
  missedDriveMi: 0.2,
  routeBundleMaxBytes: 900_000,
  polylineToleranceM: 5,
  bundleToleranceM: 40,
  leaseS: 90,
} as const;

export const POLL_STATE_VERSION = 1;

/**
 * Vehicle commands (src/commands, docs/ARCHITECTURE.md "Vehicle commands").
 */
export const COMMANDS = {
  /**
   * The private Cloud Run service that signs commands (commands-proxy/). Cloud
   * Run's deterministic address: service name, project number, region.
   * COMMAND_PROXY_URL in the environment overrides it.
   */
  proxyUrl: 'https://wattwise-commands-737754094366.us-central1.run.app',
  /** What the owner opens on their phone to add the app's key to the car. */
  pairingUrl: `https://tesla.com/_ak/${PARTNER_DOMAIN}`,
  /** Per person: at most this many command requests in the window, refused ones included. */
  rateLimit: 20,
  rateWindowS: 10 * 60,
  /** After a wake, how long to wait for the car to come online, and how often to look (free requests). */
  wakeTimeoutS: 45,
  wakePollS: 3,
  /** Pause before the one refresh that follows a successful command, so the car reports the new state. */
  refreshDelayS: 2,
  /**
   * Signed requests assumed for one command when the proxy did not say how
   * many it made: the command plus a handshake with each of the car's two
   * domains.
   */
  assumedRequests: 3,
  /** A "paired" answer is believed this long; an "unpaired" one only briefly, so pairing shows up at once. */
  pairedTtlS: 24 * 3600,
  unpairedTtlS: 60,
  /** Cabin set point Tesla accepts, in Celsius (59 to 82 F). */
  tempMinC: 15,
  tempMaxC: 28,
  chargeLimitMin: 50,
  chargeLimitMax: 100,
  ampsMin: 5,
  ampsMax: 48,
} as const;
