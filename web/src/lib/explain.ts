/**
 * "How this is worked out": one plain-words note per figure, written once and shown wherever the figure
 * appears. Keep these in step with docs/STATS.md.
 */
export interface Explain {
  title: string;
  /** The formula in plain words. */
  how: string;
  /** What goes in. */
  inputs: string[];
  /** What to keep in mind when reading it. */
  caveat?: string;
}

const E = {
  k: {
    title: 'Rated efficiency',
    how: 'How much energy the car counts as one mile of rated range. For every charge longer than 10 minutes that ends at or below 95%, energy added is divided by rated miles gained; the most common result is used.',
    inputs: ['Energy added per charge', 'Rated range at the start and end of each charge'],
    caveat: 'If there are too few charges to work it out, a standard figure for the model is used instead and the page says so.',
  },
  netWhPerMi: {
    title: 'Driving consumption',
    how: 'Rated miles used while driving, times the rated efficiency, divided by miles driven. Everything is summed first and divided once, so short drives do not skew it.',
    inputs: ['Rated range at the start and end of each drive', 'Distance of each drive', 'Rated efficiency (Wh per rated mile)'],
    caveat: 'Drives that used under 0.1 rated mile are left out. This counts driving only, not what the car uses while parked.',
  },
  grossWhPerMi: {
    title: 'Consumption including parked losses',
    how: 'Rated miles lost between one event and the next (driving and parked), times the rated efficiency, divided by the distance the odometer moved.',
    inputs: ['Rated range at every drive and charge', 'Odometer readings', 'Rated efficiency (Wh per rated mile)'],
    caveat: 'Always higher than driving consumption. The difference is what the car spends while parked: staying awake, Sentry, preconditioning.',
  },
  effPct: {
    title: 'Efficiency',
    how: 'Miles driven divided by rated miles used, as a percentage. 100% means the car went exactly as far as its rated range said it would.',
    inputs: ['Distance of each drive', 'Rated range used on each drive'],
    caveat: 'Summed over all drives in the period, not an average of per-drive percentages.',
  },
  byTemp: {
    title: 'Efficiency by temperature',
    how: 'Drives are grouped by the outside temperature the car reported, in steps of 5°C. Each bar is the consumption of all drives in that group, summed then divided.',
    inputs: ['Outside temperature of each drive', 'Distance and rated range used'],
    caveat: 'Bars built on fewer than 5 drives are grayed: one unusual drive can move them a lot.',
  },
  bySpeed: {
    title: 'Efficiency by speed',
    how: "Drives are grouped by their average speed, in steps of 10 mph. Each bar is the consumption of all drives in that group, summed then divided.",
    inputs: ['Average speed of each drive', 'Distance and rated range used'],
    caveat: 'This is the average over a whole drive, stops included, so a highway run with a town at each end lands in a lower group than its cruising speed.',
  },
  speedHist: {
    title: 'Time at speed',
    how: 'Every drive records its speed a few times a minute. The time between readings is added to a 5 mph bin for the speed at that moment.',
    inputs: ['The speed trace of each drive (up to 240 points per drive)'],
    caveat: 'Long drives are sampled more coarsely, so this is a good picture rather than an exact count.',
  },
  driveLength: {
    title: 'Drive length',
    how: 'Each drive is counted once, in the group for its distance.',
    inputs: ['Distance of each drive'],
  },
  capacity: {
    title: 'Battery capacity',
    how: "At the end of a charge, rated range divided by battery percentage gives the range at 100%; times the rated efficiency gives usable capacity in kWh. Readings are grouped into two-week periods and the middle one is kept. 'New' is the highest two-week figure seen.",
    inputs: ['Rated range and battery level at the end of each charge', 'Rated efficiency (Wh per rated mile)'],
    caveat: 'Only charges that end at 50% or higher are used. This is an estimate from what the car displays, not a measurement: cold weather and software updates move it, so it is shown as a band.',
  },
  degradation: {
    title: 'Capacity lost',
    how: "The latest capacity estimate compared with the highest ever seen, as a percentage. The band comes from how far recent readings spread around the latest one.",
    inputs: ['Two-week capacity estimates'],
    caveat: 'If tracking started after the car was new, the real loss since new is larger than this.',
  },
  projection: {
    title: 'Capacity projection',
    how: 'A trend is fitted through the capacity estimates against the odometer and carried forward. The range around each figure widens the further out it goes.',
    inputs: ['Two-week capacity estimates', 'Odometer at each estimate'],
    caveat: 'Batteries usually lose capacity fastest when new and then level off, so a straight trend tends to be pessimistic. Treat it as a rough guide.',
  },
  cycles: {
    title: 'Charge cycles',
    how: 'Total energy added, divided by the capacity when new. One cycle is the equivalent of one full 0 to 100% charge, however it was spread over sessions.',
    inputs: ['Energy added over all charges', 'Capacity when new'],
  },
  range100: {
    title: 'Range at 100%',
    how: 'Each time a charge ends at 80% or higher, rated range is divided by the battery percentage. The month shows the average of those.',
    inputs: ['Rated range and battery level at the end of charges that reach 80% or more'],
    caveat: 'Cold weather and software updates move it a little from month to month.',
  },
  drain: {
    title: 'Parked loss',
    how: 'Each stretch between the end of one drive or charge and the start of the next counts when it lasts 6 hours or more, the car moved less than 0.6 miles, and range did not go up. Rated miles lost, times the rated efficiency, divided by the hours parked gives the average power.',
    inputs: ['Rated range at the end of one event and the start of the next', 'Odometer', 'Rated efficiency (Wh per rated mile)'],
    caveat: 'Short stops are left out, so this is the overnight and long-stay picture. Sentry, cabin protection, cold weather and apps that keep the car awake all raise it.',
  },
  chargeSoc: {
    title: 'Where charges start and end',
    how: 'Each session is counted once in the 5% group for its starting battery level, and once for its ending level.',
    inputs: ['Battery level at the start and end of each session'],
    caveat: 'Top-ups under 1 kWh are left out.',
  },
  above90: {
    title: 'Days charged above 90%',
    how: 'The number of days on which any charge ended above 90%, compared with all the days the car was charged.',
    inputs: ['Battery level at the end of each session'],
    caveat: 'Whether that matters depends on the battery chemistry: some packs are meant to be charged to 100% regularly.',
  },
  dcCurve: {
    title: 'Fast charging curve',
    how: 'Every fast-charge session records its power as the battery fills. For each 5% of battery, the middle power across all sessions is the solid line; the dashed line is the level only one session in ten beats.',
    inputs: ['Power and battery level through each fast-charge session'],
    caveat: 'Battery temperature, the charger and how busy the site is all change the curve. Points built on few sessions are faded.',
  },
  acPower: {
    title: 'AC charging power',
    how: 'Each AC session is counted once, by the highest power it reached.',
    inputs: ['Peak power of each AC session'],
  },
  costPerKwh: {
    title: 'Cost per kWh',
    how: 'Total cost divided by the energy on the sessions that have a cost.',
    inputs: ['Cost and energy of each session that has a cost'],
    caveat: 'Sessions with no cost recorded are left out of both sides, not counted as free.',
  },
  offPeak: {
    title: 'Off-peak share',
    how: 'The share of AC energy that went in on sessions started between 10 PM and 6 AM.',
    inputs: ['Start time and energy of each AC session'],
    caveat: 'A session is counted by when it started, even if it ran past 6 AM.',
  },
  topPlaces: {
    title: 'Where the energy came from',
    how: 'Sessions are grouped by the saved place they happened at, or by charger site, and ranked by energy.',
    inputs: ['Place, energy and cost of each session'],
  },
  savings: {
    title: 'Savings against a gas car',
    how: 'Fuel avoided is miles driven divided by the comparison car\'s mpg, times the gas price. Savings are that minus what charging cost.',
    inputs: ['Miles driven', 'Charging cost, where it is known', 'Your comparison car: mpg and gas price'],
    caveat: 'Only energy with a known cost is counted on the charging side, so when some cost is missing the saving is scaled to the share of miles that energy covers. Fuel only: no insurance, servicing or tires.',
  },
  co2: {
    title: 'CO2 avoided',
    how: 'Gas burned would have been miles divided by mpg, at 8.887 kg of CO2 per gallon. From that is taken the energy charged, plus charging losses, times the carbon intensity of the grid.',
    inputs: ['Miles driven and energy charged', 'Your comparison car: mpg', 'Grid intensity (kg per kWh) and charging loss'],
    caveat: 'Tailpipe against power generation only. It leaves out making the car and battery, and refining and delivering fuel.',
  },
  trips: {
    title: 'Road trips',
    how: 'A trip starts when the car goes 75 miles or more from home, or stays away overnight, and ends when it is back home.',
    inputs: ['Start and end points of each drive', 'Home: the place marked as home, or the most common overnight spot'],
  },
  visited: {
    title: 'Places visited',
    how: 'Each drive\'s route is matched to the states, provinces and countries it passes through. Destinations are the spots where drives most often end, grouped when they are close together.',
    inputs: ['Route and end point of each drive'],
    caveat: 'No coordinates are kept in these summaries, only names and counts.',
  },
  records: {
    title: 'Records',
    how: 'The highest or lowest value over every drive and charge in the period. Efficiency records only consider drives of 20 miles or more, so a short downhill run cannot take the title.',
    inputs: ['Every drive and charge in the period'],
  },
  streak: {
    title: 'Longest streak',
    how: 'The most days in a row with at least one drive.',
    inputs: ['The day of each drive'],
  },
  patterns: {
    title: 'When you drive and charge',
    how: 'Each drive and each charge is counted once, in the square for the weekday and hour it started, in your local time.',
    inputs: ['Start time of each drive and charge'],
  },
  mileage: {
    title: 'Mileage',
    how: 'The per-day figures are odometer distance over the last 30 and 365 days divided by the days. The projection is the yearly pace carried over twelve months.',
    inputs: ['Odometer readings from drives and charges'],
    caveat: 'With less than a year of history the yearly pace is scaled up from what there is, so it is shown as "about".',
  },
  coverage: {
    title: 'Data coverage',
    how: 'Miles in recorded drives compared with how far the odometer moved over the same period.',
    inputs: ['Distance of each recorded drive', 'Odometer at the first and last event'],
    caveat: 'Under 100% means some driving was not recorded, usually from a gap in the import or the car being out of signal.',
  },
  calendar: {
    title: 'Calendar',
    how: 'Each square is one day in your local time: every drive and charge that started that day is added up.',
    inputs: ['Distance and duration of each drive', 'Energy and cost of each charge'],
    caveat: 'A blank square means nothing was recorded that day, which is not always the same as not driving.',
  },
  timeline: {
    title: 'Awake and asleep',
    how: 'Wattwise checks whether the car is awake every few minutes without waking it, and reads its data only while it is already awake. Each band is the time between one state change and the next.',
    inputs: ['State checks through the day', 'Readings taken while the car is awake'],
    caveat: 'Requests are this app\'s own paid calls to Tesla that day. A sleeping car is never woken to fill a gap, so quiet stretches have no readings.',
  },
  tires: {
    title: 'Tire pressure',
    how: 'The car reports pressures only while it is awake and has been driven recently. Each point is the day\'s average for one tire.',
    inputs: ['Tire pressure readings through each day'],
    caveat: 'Pressure rises as tires warm up and drops in cold weather, by a few psi either way.',
  },
} satisfies Record<string, Explain>;

export type ExplainId = keyof typeof E;
export const EXPLAIN: Record<ExplainId, Explain> = E;
