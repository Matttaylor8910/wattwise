import { getApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { DEFAULT_TIMEZONE } from './config';
import type { AppConfig, Place } from './types';
import { isValidTimeZone } from './util/time';

let cached: Firestore | undefined;

/**
 * The default Admin app. firebase-functions registers its own *named* app, so counting
 * apps says nothing about whether the default one exists: ask for it and create it if missing.
 */
function defaultApp(): App {
  try {
    return getApp();
  } catch {
    return initializeApp();
  }
}

export function db(): Firestore {
  if (!cached) {
    cached = getFirestore(defaultApp());
    cached.settings({ ignoreUndefinedProperties: true });
  }
  return cached;
}

/** Tiny time-boxed cache for documents that change rarely (config, places, members). */
export class Cached<T> {
  private value?: T;
  private at = 0;
  constructor(
    private readonly ttlMs: number,
    private readonly load: () => Promise<T>,
  ) {}
  async get(now = Date.now()): Promise<T> {
    if (this.value === undefined || now - this.at > this.ttlMs) {
      this.value = await this.load();
      this.at = now;
    }
    return this.value;
  }
  clear(): void {
    this.value = undefined;
    this.at = 0;
  }
}

export async function loadAppConfig(fs: Firestore): Promise<AppConfig> {
  const snap = await fs.doc('config/app').get();
  const d = snap.data() ?? {};
  const rate = d.homeRatePerKwh;
  return {
    timezone: isValidTimeZone(d.timezone) ? d.timezone : DEFAULT_TIMEZONE,
    homeRatePerKwh: typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 ? rate : undefined,
    currency: 'USD',
  };
}

export async function loadPlaces(fs: Firestore): Promise<Place[]> {
  const snap = await fs.collection('places').limit(200).get();
  const out: Place[] = [];
  for (const doc of snap.docs) {
    const d = doc.data();
    if (typeof d.lat !== 'number' || typeof d.lng !== 'number' || typeof d.name !== 'string') continue;
    out.push({
      id: doc.id,
      name: d.name,
      lat: d.lat,
      lng: d.lng,
      radiusM: typeof d.radiusM === 'number' && d.radiusM > 0 ? d.radiusM : 100,
      ratePerKwh: typeof d.ratePerKwh === 'number' && Number.isFinite(d.ratePerKwh) ? d.ratePerKwh : undefined,
      isHome: d.isHome === true,
    });
  }
  return out;
}

const TEN_MIN = 10 * 60_000;
export const appConfigCache = new Cached<AppConfig>(TEN_MIN, () => loadAppConfig(db()));
export const placesCache = new Cached<Place[]>(TEN_MIN, () => loadPlaces(db()));
