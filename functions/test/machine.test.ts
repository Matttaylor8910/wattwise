import { describe, expect, it } from 'vitest';
import { CADENCE } from '../src/config';
import { DRIVE_STRIDE } from '../src/types';
import { isPhantomDrive, mergeKnown, probeSignature, thin } from '../src/poller/machine';
import { MIN, T0, chargesOf, drivesOf, driving, parked, run, type CarFrame } from './fakeCar';

const online = (car = parked()): CarFrame => ({ conn: 'online', car });

describe('idle cost', () => {
  it('an asleep car costs no paid requests and no writes after the first tick', async () => {
    const log = await run(() => ({ conn: 'asleep', car: parked() }), 180);
    expect(log.paid).toBe(0);
    expect(log.probes).toBe(1); // one free snapshot to fill the dashboard, then nothing
    expect(log.writes).toBe(1); // unknown -> asleep, once
    expect(log.state.activity).toBe('asleep');
  });

  it('an online, idle car is sampled once then left alone for the sleep window', async () => {
    const log = await run(() => online(), 30);
    // first sample when it comes online, one follow-up while the probe proves itself
    expect(log.paid).toBeLessThanOrEqual(2);
    expect(log.paidAt[0]).toBe(0);
    // the free probe runs on the other ticks and changes nothing
    expect(log.probes).toBeGreaterThan(20);
    expect(log.writes).toBeLessThanOrEqual(6);
  });

  it('a car that never sleeps (Sentry on) settles at two paid requests an hour or fewer', async () => {
    const log = await run(() => online(parked({ sentryMode: true })), 24 * 60);
    const lastSixHours = log.paidAt.filter((m) => m >= 18 * 60).length;
    expect(lastSixHours).toBeLessThanOrEqual(4);
    expect(log.paid).toBeLessThan(30);
  });

  it('never samples a car that is asleep, even when a sample is overdue', async () => {
    const log = await run((m) => (m < 5 ? online() : { conn: 'asleep' }), 240);
    expect(log.paidAt.every((m) => m < 5)).toBe(true);
  });
});

describe('stale cached data', () => {
  it('fills the dashboard for a car that was asleep from the start, without a paid request', async () => {
    const log = await run(() => ({ conn: 'asleep', car: parked({ batteryLevel: 63, ratedRangeMi: 190 }) }), 10);
    expect(log.paid).toBe(0);
    expect(log.probes).toBe(1);
    expect(log.state.known?.batteryLevel).toBe(63);
    expect(log.state.activity).toBe('asleep');
    expect(log.results[0]!.publish).toBe(true);
  });

  it('gives up quietly when the cached endpoint is unsupported', async () => {
    const log = await run(() => ({ conn: 'asleep', cached: 'unsupported' }), 30);
    expect(log.probes).toBe(1);
    expect(log.writes).toBe(1);
  });

  it('never opens a charge from an hours-old snapshot', async () => {
    // The cache still says "Charging" from last night; the car is in fact done.
    const log = await run((m) => {
      const car = parked({ chargingState: 'Complete', energyAddedKwh: 30, batteryLevel: 80 });
      if (m < 3) return { conn: 'online', car, cached: { kind: 'ok', sample: { t: T0, partial: true, dataT: T0 - 6 * 3600_000, chargingState: 'Charging', chargerPowerKw: 11, batteryLevel: 71, energyAddedKwh: 20 } } };
      return { conn: 'online', car };
    }, 30);
    expect(chargesOf(log)).toHaveLength(0);
    expect(log.effects.filter((e) => e.kind === 'chargeStarted')).toHaveLength(0);
    expect(log.state.known?.chargingState).toBe('Complete');
  });
});

describe('drive detection', () => {
  // asleep, wakes at 5 with the driver getting in, drives 6..25, parks at 26
  const commute = (m: number): CarFrame => {
    if (m < 5) return { conn: 'asleep' };
    if (m === 5) return online(parked({ userPresent: true, doorsOpen: true, locked: false }));
    if (m <= 25) return online(driving((m - 5) * 0.5));
    return online(parked({ odometerMi: 1010, lng: 20 + 10 / 68, batteryLevel: 67, ratedRangeMi: 200 }));
  };

  it('records one drive with odometer distance, start and end', async () => {
    const log = await run(commute, 60);
    const drives = drivesOf(log);
    expect(drives).toHaveLength(1);
    const d = drives[0]!;
    expect(d.startOdo).toBe(1000);
    expect(d.endOdo).toBe(1010);
    expect(d.startT).toBe(T0 + 5 * MIN); // last sample seen parked
    expect(d.endT).toBe(T0 + 26 * MIN); // first sample parked again
    expect(d.partial).toBe(false);
    expect(d.startLat).toBe(10);
    expect(d.endLng).toBeCloseTo(20 + 10 / 68, 6);
    expect(d.startBattery).toBe(70);
    expect(d.endBattery).toBe(67);
    expect(d.maxSpeed).toBe(30);
    expect(d.pts.length / DRIVE_STRIDE).toBeGreaterThanOrEqual(21);
  });

  it('samples every minute while driving and backs off afterwards', async () => {
    const log = await run(commute, 120);
    const whileDriving = log.paidAt.filter((m) => m >= 6 && m <= 25).length;
    expect(whileDriving).toBe(20);
    const afterwards = log.paidAt.filter((m) => m > 30).length;
    expect(afterwards).toBeLessThanOrEqual(3);
    expect(log.state.activity).toBe('parked');
    expect(log.state.drive).toBeUndefined();
  });

  it('shows driving while the drive is open and parked after the debounce', async () => {
    const mid = await run(commute, 20);
    expect(mid.state.activity).toBe('driving');
    expect(mid.state.drive).toBeDefined();
    const justParked = await run(commute, 27);
    expect(drivesOf(justParked)).toHaveLength(0); // still inside the debounce
    const done = await run(commute, 30);
    expect(drivesOf(done)).toHaveLength(1);
  });

  it('a stop shorter than the debounce does not split the drive', async () => {
    const log = await run((m) => {
      if (m === 0) return online();
      if (m <= 10) return online(driving(m * 0.5));
      if (m === 11) return online(parked({ odometerMi: 1005, lng: 20 + 5 / 68, userPresent: true }));
      if (m <= 20) return online(driving(5 + (m - 11) * 0.5));
      return online(parked({ odometerMi: 1009.5, lng: 20 + 9.5 / 68 }));
    }, 40);
    const drives = drivesOf(log);
    expect(drives).toHaveLength(1);
    expect(drives[0]!.endOdo).toBe(1009.5);
  });

  it('discards a phantom drive: into gear and back with no distance', async () => {
    const log = await run((m) => {
      if (m === 3) return online(parked({ shiftState: 'D', speedMph: 0, userPresent: true }));
      return online(parked({ userPresent: m >= 2 && m <= 6 }));
    }, 30);
    expect(drivesOf(log)).toHaveLength(0);
    expect(log.state.drive).toBeUndefined();
  });

  it('closes an open drive when the car falls asleep', async () => {
    const log = await run((m) => {
      if (m === 0) return online();
      if (m <= 10) return online(driving(m * 0.5));
      return { conn: 'asleep' };
    }, 15);
    const drives = drivesOf(log);
    expect(drives).toHaveLength(1);
    expect(drives[0]!.endOdo).toBe(1005);
    expect(drives[0]!.partial).toBe(true); // the end was not observed
    expect(log.state.activity).toBe('asleep');
    expect(log.state.known?.speedMph).toBe(0); // the dashboard does not show a sleeping car at 30 mph
    expect(log.state.known?.shiftState).toBeNull();
  });

  it('keeps one drive through a loss of coverage', async () => {
    const log = await run((m) => {
      if (m === 0) return online();
      if (m <= 10) return online(driving(m * 0.5));
      if (m <= 18) return { conn: 'offline' };
      if (m <= 30) return online(driving(m * 0.5));
      return online(parked({ odometerMi: 1015, lng: 20 + 15 / 68 }));
    }, 45);
    const drives = drivesOf(log);
    expect(drives).toHaveLength(1);
    expect(drives[0]!.startOdo).toBe(1000);
    expect(drives[0]!.endOdo).toBe(1015);
    // no paid requests while offline
    expect(log.paidAt.filter((m) => m > 10 && m <= 18)).toHaveLength(0);
  });

  it('gives up on a drive after two hours offline', async () => {
    const log = await run((m) => {
      if (m === 0) return online();
      if (m <= 10) return online(driving(m * 0.5));
      return { conn: 'offline' };
    }, 10 + CADENCE.offlineDriveGraceS / 60 + 3);
    expect(drivesOf(log)).toHaveLength(1);
    expect(drivesOf(log)[0]!.endOdo).toBe(1005);
  });
});

describe('a drive that starts inside a sleep window', () => {
  // No free probe (unsupported), so nothing can notice the car leaving.
  const noProbe = (f: CarFrame): CarFrame => ({ ...f, cached: 'unsupported' });

  it('is still recorded when the car is caught mid-drive: start backfilled from the last parked sample', async () => {
    const log = await run((m) => {
      if (m < 12) return noProbe(online());
      // leaves at 12 and keeps driving for an hour
      return noProbe(online(driving((m - 12) * 0.5)));
    }, 90);
    // parked until the end of the script: close it by letting it park
    const end = await run(
      () => noProbe(online(parked({ odometerMi: 1000 + (90 - 12) * 0.5, lng: 20 + 39 / 68 }))),
      10,
      { start: log.state, from: 90 },
    );
    const drives = [...drivesOf(log), ...drivesOf(end)];
    expect(drives).toHaveLength(1);
    const d = drives[0]!;
    expect(d.backfilled).toBe(true);
    expect(d.partial).toBe(true);
    expect(d.startOdo).toBe(1000); // true start odometer
    expect(d.startLat).toBe(10); // and position: where it was parked
    expect(d.startLng).toBe(20);
    expect(d.endOdo).toBe(1039);
    // first motion was noticed at the end of the first sleep window, not before
    expect(d.startT).toBeGreaterThan(T0 + 12 * MIN);
    expect(d.startT).toBeLessThanOrEqual(T0 + (5 + CADENCE.sleepWindowsNoProbeS[0]! / 60 + 2) * MIN);
  });

  it('records a whole drive that happened unseen as a partial drive from the odometer', async () => {
    const log = await run((m) => {
      if (m < 8) return noProbe(online());
      if (m < 18) return noProbe(online(driving((m - 8) * 0.5)));
      return noProbe(online(parked({ odometerMi: 1005, lng: 20 + 5 / 68, batteryLevel: 68, ratedRangeMi: 205 })));
    }, 60);
    // The watch sample lands at minute 5, the next one after the 20 minute window (25).
    expect(log.paidAt.filter((m) => m >= 8 && m < 18)).toHaveLength(0);
    const drives = drivesOf(log);
    expect(drives).toHaveLength(1);
    const d = drives[0]!;
    expect(d.partial).toBe(true);
    expect(d.startOdo).toBe(1000);
    expect(d.endOdo).toBe(1005);
    expect(d.startLng).toBe(20);
    expect(d.endLng).toBeCloseTo(20 + 5 / 68, 6);
    expect(d.pts).toHaveLength(0); // no invented route
  });

  it('with a healthy probe the drive is caught within a minute of the door opening', async () => {
    const log = await run((m) => {
      if (m < 70) return online();
      if (m === 70) return online(parked({ userPresent: true, doorsOpen: true, locked: false }));
      if (m <= 90) return online(driving((m - 70) * 0.5));
      return online(parked({ odometerMi: 1010, lng: 20 + 10 / 68 }));
    }, 110);
    const d = drivesOf(log)[0]!;
    expect(drivesOf(log)).toHaveLength(1);
    expect(d.backfilled).toBe(false);
    expect(d.startOdo).toBe(1000);
    expect(d.startT).toBeLessThanOrEqual(T0 + 71 * MIN);
    expect(log.paidAt).toContain(70);
    // nothing was spent between settling down and the door opening
    expect(log.paidAt.filter((m) => m > 21 && m < 70)).toHaveLength(0);
  });
});

describe('charge detection', () => {
  // plugged in at minute 3, 11 kW until 123, then Complete
  const session = (m: number): CarFrame => {
    if (m < 3) return online();
    if (m < 123) {
      const kwh = ((m - 3) * 11) / 60;
      return online(
        parked({
          chargingState: 'Charging',
          chargerPowerKw: 11,
          energyAddedKwh: Math.round(kwh * 100) / 100,
          batteryLevel: 50 + Math.floor((m - 3) / 4),
          ratedRangeMi: 150 + (m - 3) * 0.75,
          minutesToFull: 123 - m,
        }),
      );
    }
    return online(parked({ chargingState: 'Complete', energyAddedKwh: 22, batteryLevel: 80, ratedRangeMi: 240 }));
  };

  it('records an AC session from the free probe plus sparse paid samples', async () => {
    const log = await run(session, 150);
    const charges = chargesOf(log);
    expect(charges).toHaveLength(1);
    const c = charges[0]!;
    expect(c.endReason).toBe('Complete');
    expect(c.dc).toBe(false);
    expect(c.energyAdded).toBe(22);
    expect(c.startBattery).toBe(50);
    expect(c.endBattery).toBe(80);
    expect(c.endRange).toBe(240);
    expect(c.maxPower).toBe(11);
    expect(c.startT).toBe(T0 + 3 * MIN);
    expect(c.endT).toBe(T0 + 123 * MIN);
    expect(c.lat).toBe(10);
    // one paid sample every ten minutes, not every minute
    const during = log.paidAt.filter((m) => m >= 3 && m < 123).length;
    expect(during).toBeGreaterThanOrEqual(10);
    expect(during).toBeLessThanOrEqual(16);
    expect(log.effects.filter((e) => e.kind === 'chargeStarted')).toHaveLength(1);
  });

  it('shows charging while it lasts', async () => {
    const log = await run(session, 60);
    expect(log.state.activity).toBe('charging');
    expect(log.state.known?.chargingState).toBe('Charging');
  });

  it('treats a short interruption as the same session and a long one as the end', async () => {
    const log = await run((m) => {
      const base = { energyAddedKwh: Math.min(m, 60) * 0.2, batteryLevel: 40 + Math.floor(Math.min(m, 60) / 5), chargeLimitSoc: 90 };
      if (m >= 30 && m < 34) return online(parked({ ...base, chargingState: 'Stopped' }));
      if (m >= 60) return online(parked({ ...base, chargingState: 'Stopped' }));
      return online(parked({ ...base, chargingState: 'Charging', chargerPowerKw: 11 }));
    }, 90);
    const charges = chargesOf(log);
    expect(charges).toHaveLength(1);
    const c = charges[0]!;
    expect(c.endReason).toBe('Stopped');
    expect(c.endT).toBe(T0 + 60 * MIN); // when it stopped, not when the grace ran out
    expect(c.energyAdded).toBeCloseTo(12, 5);
    expect(c.endBattery).toBe(52);
    expect(log.effects.filter((e) => e.kind === 'chargeStarted')).toHaveLength(1);
  });

  it('marks a Supercharger session as DC and samples it every two minutes', async () => {
    const log = await run((m) => {
      if (m < 2) return online();
      if (m < 32) {
        return online(
          parked({
            chargingState: 'Charging',
            chargerPowerKw: 150 - (m - 2) * 3,
            fastChargerPresent: true,
            fastChargerType: 'Tesla',
            energyAddedKwh: (m - 2) * 1.8,
            batteryLevel: 20 + (m - 2) * 2,
          }),
        );
      }
      return online(parked({ chargingState: 'Disconnected', energyAddedKwh: 54, batteryLevel: 80, fastChargerPresent: false }));
    }, 45);
    const c = chargesOf(log)[0]!;
    expect(chargesOf(log)).toHaveLength(1);
    expect(c.dc).toBe(true);
    expect(c.fastChargerType).toBe('Tesla');
    expect(c.maxPower).toBe(150);
    expect(c.energyAdded).toBe(54);
    expect(c.endReason).toBe('Disconnected');
    const during = log.paidAt.filter((m) => m >= 2 && m < 32).length;
    expect(during).toBeGreaterThanOrEqual(13);
    expect(during).toBeLessThanOrEqual(17);
  });

  it('ends the charge when the car drives off', async () => {
    const log = await run((m) => {
      if (m < 20) return online(parked({ chargingState: 'Charging', chargerPowerKw: 7, energyAddedKwh: m * 0.1, batteryLevel: 60 + Math.floor(m / 10) }));
      if (m === 20) return online(parked({ chargingState: 'Disconnected', energyAddedKwh: 2, batteryLevel: 62, userPresent: true }));
      if (m < 40) return online(driving((m - 20) * 0.5, { chargingState: 'Disconnected' }));
      return online(parked({ odometerMi: 1009.5, lng: 20 + 9.5 / 68 }));
    }, 50);
    expect(chargesOf(log)).toHaveLength(1);
    expect(drivesOf(log)).toHaveLength(1);
    expect(chargesOf(log)[0]!.endT).toBeLessThanOrEqual(T0 + 21 * MIN);
  });

  it('finishes a charge from the cached snapshot when the car goes to sleep', async () => {
    const log = await run((m) => {
      if (m < 30) return online(parked({ chargingState: 'Charging', chargerPowerKw: 11, energyAddedKwh: m * 0.18, batteryLevel: 70 + Math.floor(m / 3) }));
      return { conn: 'asleep', car: parked({ chargingState: 'Complete', energyAddedKwh: 5.6, batteryLevel: 80 }) };
    }, 40);
    const c = chargesOf(log)[0]!;
    expect(chargesOf(log)).toHaveLength(1);
    expect(c.endReason).toBe('Complete');
    expect(c.energyAdded).toBe(5.6);
    expect(c.endBattery).toBe(80);
    expect(log.paidAt.every((m) => m < 30)).toBe(true);
  });

  it('ignores a phantom charge with no energy', async () => {
    const log = await run((m) => {
      if (m === 2) return online(parked({ chargingState: 'Charging', chargerPowerKw: 0, energyAddedKwh: 0 }));
      return online();
    }, 20);
    expect(chargesOf(log)).toHaveLength(0);
  });
});

describe('errors and limits', () => {
  it('429: waits out Retry-After, then carries on', async () => {
    const log = await run((m) => {
      if (m < 3) return online(parked({ userPresent: m === 2 }));
      if (m === 6) return { conn: 'online', car: driving(1.5), paid: { kind: 'rateLimited', retryAfterS: 300 } };
      return online(driving((m - 3) * 0.5));
    }, 20);
    // sampled every minute, limited at 6, silent until the limit lifts at 11
    expect(log.paidAt).toContain(5);
    expect(log.paidAt.filter((m) => m > 6 && m < 11)).toHaveLength(0);
    expect(log.paidAt).toContain(11);
    expect(log.state.rateLimitedUntil).toBeUndefined();
    expect(log.state.drive).toBeDefined(); // the drive survived the gap
  });

  it('429 without Retry-After backs off on its own', async () => {
    const log = await run((m) => (m >= 2 && m < 12 ? { conn: 'online', car: parked(), paid: { kind: 'rateLimited' }, force: true } : online()), 12);
    const limited = log.paidAt.filter((m) => m >= 2).length;
    expect(limited).toBeLessThanOrEqual(4); // not ten
  });

  it('408 while listed online: backs off instead of paying every minute', async () => {
    const log = await run((m) => (m < 30 ? { conn: 'online', car: parked(), paid: { kind: 'unavailable' }, cached: 'unsupported' } : online()), 30);
    expect(log.paid).toBeLessThanOrEqual(6);
    expect(log.state.failures).toBeGreaterThan(0);
  });

  it('a Tesla 5xx changes nothing but the retry time', async () => {
    const log = await run((m) => (m === 0 ? { conn: 'online', car: parked(), paid: { kind: 'error', status: 503, message: '' } } : online()), 5);
    expect(log.state.failures).toBe(0);
    expect(log.state.known?.batteryLevel).toBe(70);
  });

  it('hard budget cap: no paid requests, but the free probe still tracks a charge', async () => {
    const log = await run(
      (m) => {
        if (m < 5) return online();
        if (m < 65) return online(parked({ chargingState: 'Charging', chargerPowerKw: 11, energyAddedKwh: (m - 5) * 0.18, batteryLevel: 50 + Math.floor((m - 5) / 3) }));
        return online(parked({ chargingState: 'Complete', energyAddedKwh: 10.8, batteryLevel: 70 }));
      },
      80,
      { throttle: 3 },
    );
    expect(log.paid).toBe(0);
    const c = chargesOf(log)[0]!;
    expect(chargesOf(log)).toHaveLength(1);
    expect(c.energyAdded).toBe(10.8);
    expect(c.endBattery).toBe(70);
    expect(log.state.known?.batteryLevel).toBe(70);
  });

  it('throttle level 1 leaves driving alone and stretches parked windows', async () => {
    const frames = (m: number): CarFrame => (m < 3 ? online(parked({ userPresent: m === 2 })) : online(driving((m - 2) * 0.5)));
    const slow = await run(frames, 43, { throttle: 1 });
    // every minute once the drive is open (the first minute rides on the stretched pre-drive interval)
    expect(slow.paidAt.filter((m) => m >= 4)).toHaveLength(39);
    expect(slow.state.drive?.startOdo).toBe(1000);
    const idle = await run(() => online(parked({ sentryMode: true })), 12 * 60);
    const idleSlow = await run(() => online(parked({ sentryMode: true })), 12 * 60, { throttle: 1 });
    expect(idleSlow.paid).toBeLessThan(idle.paid);
  });

  it('throttle level 2: driving is sampled half as often', async () => {
    const frames = (m: number): CarFrame => (m < 3 ? online(parked({ userPresent: m === 2 })) : online(driving((m - 2) * 0.5)));
    const normal = await run(frames, 43);
    const slow = await run(frames, 43, { throttle: 2 });
    expect(normal.paidAt.filter((m) => m >= 3)).toHaveLength(40);
    expect(slow.paidAt.filter((m) => m >= 3).length).toBeLessThanOrEqual(21);
    expect(slow.paidAt.filter((m) => m >= 3).length).toBeGreaterThanOrEqual(19);
    expect(slow.state.drive).toBeDefined();
  });

  it('a manual refresh samples at once, but never a sleeping car', async () => {
    const awake = await run((m) => ({ ...online(), force: m === 15 }), 20);
    expect(awake.paidAt).toContain(15);
    const asleep = await run((m) => ({ conn: 'asleep', force: m === 15 }), 20);
    expect(asleep.paid).toBe(0);
  });
});

describe('helpers', () => {
  it('thin halves a buffer and keeps both ends', () => {
    const pts = Array.from({ length: 7 * 3 }, (_, i) => i);
    const out = thin(pts, 3);
    expect(out.length).toBe(4 * 3);
    expect(out.slice(0, 3)).toEqual([0, 1, 2]);
    expect(out.slice(-3)).toEqual([18, 19, 20]);
  });

  it('a partial snapshot never overwrites position or odometer', () => {
    const known = mergeKnown(undefined, { t: 1, ...parked() });
    const merged = mergeKnown(known, { t: 2, partial: true, batteryLevel: 65, locked: false });
    expect(merged.batteryLevel).toBe(65);
    expect(merged.locked).toBe(false);
    expect(merged.lat).toBe(10);
    expect(merged.odometerMi).toBe(1000);
    // and sensor noise does not count as a change
    expect(mergeKnown(merged, { t: 3, partial: true, insideTempC: 20.4, batteryLevel: 65 })).toBe(merged);
  });

  it('probe signature ignores battery while charging', () => {
    const a = probeSignature({ t: 0, chargingState: 'Charging', batteryLevel: 50, locked: true });
    const b = probeSignature({ t: 0, chargingState: 'Charging', batteryLevel: 51, locked: true });
    const c = probeSignature({ t: 0, chargingState: 'Charging', batteryLevel: 51, locked: false });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('phantom drive test uses odometer first, then displacement', () => {
    const base = { startT: 0, endT: 60_000, backfilled: false, partial: false, maxSpeed: 0, pts: [] };
    expect(isPhantomDrive({ ...base, startOdo: 10, endOdo: 10.02 })).toBe(true);
    expect(isPhantomDrive({ ...base, startOdo: 10, endOdo: 10.6 })).toBe(false);
    expect(isPhantomDrive({ ...base, startLat: 10, startLng: 20, endLat: 10, endLng: 20.01, maxSpeed: 20 })).toBe(false);
  });
});
