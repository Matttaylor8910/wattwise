import type { Fmt } from './format';
import type { Drive } from './types';

export interface Insight {
  tone: 'low' | 'high';
  icon: 'snow' | 'sun' | 'drives' | 'leaf' | 'info';
  text: string;
}

const FAST_MPH = 65;

/** Share of drive time above a speed, overall and for each half. */
function fastShare(d: Drive): { all: number; first: number; second: number } | null {
  const t = d.series?.t;
  const v = d.series?.speed;
  if (!t || !v || t.length < 6 || v.length < t.length) return null;
  const end = t[t.length - 1];
  const mid = (t[0] + end) / 2;
  const acc = { all: 0, first: 0, second: 0, tAll: 0, tFirst: 0, tSecond: 0 };
  for (let i = 1; i < t.length; i++) {
    const dt = t[i] - t[i - 1];
    if (dt <= 0) continue;
    const fast = (v[i] + v[i - 1]) / 2 >= FAST_MPH ? dt : 0;
    acc.all += fast;
    acc.tAll += dt;
    if (t[i] <= mid) {
      acc.first += fast;
      acc.tFirst += dt;
    } else {
      acc.second += fast;
      acc.tSecond += dt;
    }
  }
  if (!acc.tAll) return null;
  return { all: acc.all / acc.tAll, first: acc.tFirst ? acc.first / acc.tFirst : 0, second: acc.tSecond ? acc.second / acc.tSecond : 0 };
}

/**
 * One plain sentence about why a drive was notably less or more efficient than usual,
 * from the outside temperature and the speed trace. Returns null when there is nothing worth saying.
 */
export function driveInsight(d: Drive, average: number | null, fmt: Fmt): Insight | null {
  const eff = d.efficiencyPct;
  if (eff === undefined || !Number.isFinite(eff) || (d.distanceMi ?? 0) < 0.5) return null;
  const base = average ?? 90;
  const delta = eff - base;
  if (Math.abs(delta) < 12) return null;

  const temp = d.outsideTempC;
  const fast = fastShare(d);
  const fastLimit = `${fmt.speed(FAST_MPH)} ${fmt.speedU}`;

  if (delta < 0) {
    const cold = temp !== undefined && temp <= 7;
    const hot = temp !== undefined && temp >= 32;
    const quick = fast ? fast.all >= 0.4 : (d.avgSpeedMph ?? 0) >= 58;
    const short = (d.distanceMi ?? 0) < 3;
    const words: string[] = [];
    const details: string[] = [];
    if (cold) {
      words.push(temp! <= -7 ? 'Very cold' : 'Cold');
      details.push(`it was ${fmt.temp(temp)} outside`);
    } else if (hot) {
      words.push('Hot');
      details.push(`it was ${fmt.temp(temp)} outside, so the air conditioning worked hard`);
    }
    if (quick) {
      words.push('fast');
      if (fast && fast.second >= 0.6 && fast.first < 0.3) details.push(`most of the second half was above ${fastLimit}`);
      else if (fast && fast.first >= 0.6 && fast.second < 0.3) details.push(`most of the first half was above ${fastLimit}`);
      else if (fast) details.push(`${Math.round(fast.all * 100)}% of the drive was above ${fastLimit}`);
      else details.push(`the average speed was ${fmt.speed(d.avgSpeedMph)} ${fmt.speedU}`);
    }
    if (short && !quick) {
      words.push('short');
      details.push('on a trip this short most of the energy goes into warming the cabin and battery');
    }
    if (!words.length) return null;
    const head = words.join(' and ');
    const body = details.join(', and ');
    return {
      tone: 'low',
      icon: cold ? 'snow' : hot ? 'sun' : 'drives',
      text: `${head[0].toUpperCase()}${head.slice(1)}. ${body[0].toUpperCase()}${body.slice(1)}.`,
    };
  }

  const mild = temp !== undefined && temp >= 15 && temp <= 27;
  const gentle = fast ? fast.all < 0.05 && (d.maxSpeedMph ?? 0) < 60 : (d.avgSpeedMph ?? 99) < 40;
  if (eff >= 125 && !mild && !gentle) {
    return { tone: 'high', icon: 'leaf', text: 'Better than rated. That usually means a downhill run or a strong tailwind.' };
  }
  const words: string[] = [];
  const details: string[] = [];
  if (mild) {
    words.push('Mild');
    details.push(`${fmt.temp(temp)} outside`);
  }
  if (gentle) {
    words.push('steady');
    if (d.maxSpeedMph !== undefined) details.push(`speeds stayed under ${fmt.speed(Math.ceil(d.maxSpeedMph / 5) * 5)} ${fmt.speedU}`);
    else details.push('speeds stayed low');
  }
  if (!words.length) return null;
  const head = words.join(' and ');
  const body = details.join(' and ');
  return { tone: 'high', icon: 'leaf', text: `${head[0].toUpperCase()}${head.slice(1)}. ${body[0].toUpperCase()}${body.slice(1)}.` };
}
