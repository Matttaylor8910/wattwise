import type { Settings } from './types';
import type { StatsTotals } from './statsTypes';

export const KG_CO2_PER_GALLON = 8.887;

export interface Savings {
  miles: number;
  gallons: number;
  /** What the comparison car would have spent on fuel for every mile driven. */
  gasCost: number;
  chargeCost: number;
  /** Share of charged energy that has a cost, 0 to 1. */
  coverage: number;
  /** Fuel avoided minus charging cost, over the share of energy whose cost is known. Null when no cost is known. */
  saved: number | null;
  co2GasKg: number;
  co2GridKg: number;
  co2SavedKg: number;
}

/**
 * Money and CO2 against a gas car (docs/STATS.md). Cost is often known for only part of the energy,
 * so the fuel side is scaled to that same share rather than comparing all the fuel with some of the charging.
 */
export function savings(t: StatsTotals | undefined, c: Settings['comparison']): Savings | null {
  const miles = t?.distanceMi ?? 0;
  if (!(miles > 0) || !(c.mpg > 0)) return null;
  const kwh = t?.energyAddedKwh ?? 0;
  const gallons = miles / c.mpg;
  const gasCost = gallons * c.gasPricePerGal;
  const chargeCost = t?.cost ?? 0;
  const coverage = kwh > 0 ? Math.max(0, Math.min(1, (t?.costKnownKwh ?? 0) / kwh)) : 0;
  const co2GasKg = gallons * KG_CO2_PER_GALLON;
  const co2GridKg = kwh * (1 + c.chargeLossPct / 100) * c.gridKgPerKwh;
  return { miles, gallons, gasCost, chargeCost, coverage, saved: coverage > 0 ? gasCost * coverage - chargeCost : null, co2GasKg, co2GridKg, co2SavedKg: co2GasKg - co2GridKg };
}

/** "1.2 t" or "840 kg" */
export function co2Text(kg: number): string {
  const a = Math.abs(kg);
  const sign = kg < 0 ? '-' : '';
  if (a >= 1000) return `${sign}${(a / 1000).toFixed(a >= 10000 ? 0 : 1)} t`;
  return `${sign}${Math.round(a)} kg`;
}
