import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { int } from '../lib/format';
import { useDoc } from '../lib/hooks';
import { arr, monthMi, type StatsDoc } from '../lib/statsTypes';
import { dayShort, monthKey, monthName } from '../lib/time';
import type { Vehicle } from '../lib/types';
import { useData } from '../state/data';
import { Icon, type IconName } from './icons';

interface Teaser {
  key: string;
  to: string;
  icon: IconName;
  tone: string;
  k: string;
  text: ReactNode;
}

/** Up to three one-line findings from the nightly stats, each leading into Insights. Renders nothing until they exist. */
export default function GarageTeasers({ v }: { v: Vehicle }) {
  const { fmt, tz } = useData();
  const { data } = useDoc<StatsDoc>(`vehicles/${v.vin}/stats/lifetime`);
  if (!data) return null;
  const q = `?v=${encodeURIComponent(v.vin)}`;
  const out: Teaser[] = [];

  if (!v.sold) {
    const now = new Date();
    const thisKey = monthKey(now, tz);
    const [y, m] = thisKey.split('-').map(Number);
    const lastKey = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    const months = arr(data.byMonth);
    const cur = monthMi(months.find((x) => x.month === thisKey));
    const prev = monthMi(months.find((x) => x.month === lastKey));
    if (cur !== undefined && prev !== undefined && prev > 0) {
      out.push({
        key: 'month',
        to: `/insights/calendar${q}`,
        icon: 'calendar',
        tone: 'lime',
        k: monthName(m),
        text: `${fmt.dist(cur)} ${fmt.dU} so far, ${fmt.dist(prev)} in ${monthName(m === 1 ? 12 : m - 1)}`,
      });
    }
  }
  const drain = data.drain;
  if (!v.sold && drain?.miPerDay !== undefined && (drain.gaps ?? 0) >= 5) {
    out.push({
      key: 'drain',
      to: `/insights/parked${q}`,
      icon: 'moon',
      tone: 'plain',
      k: 'Parked loss',
      text: `about ${fmt.dist1(drain.miPerDay)} ${fmt.dU} a day${drain.avgW !== undefined ? `, ${int(drain.avgW)} W` : ''}`,
    });
  }
  const latest = arr(data.milestones)
    .filter((x) => x.day && x.label)
    .sort((a, b) => (a.day! < b.day! ? 1 : -1))[0];
  if (latest) {
    out.push({ key: 'milestone', to: `/insights/records${q}`, icon: 'flag', tone: 'amber', k: 'Latest milestone', text: `${latest.label}, ${dayShort(latest.day, true)}` });
  }
  if (v.sold) {
    const t = data.totals;
    if (t?.netWhPerMi !== undefined) {
      out.push({ key: 'eff', to: `/insights/efficiency${q}`, icon: 'gauge', tone: 'lime', k: 'Efficiency', text: `${int(t.netWhPerMi / (fmt.km ? 1.609344 : 1))} Wh/${fmt.dU} over its time here` });
    }
  }
  if (!out.length) return null;

  return (
    <section className="card" style={{ padding: '4px 14px' }} aria-label="Insights">
      {out.slice(0, 3).map((t, i) => (
        <Link key={t.key} to={t.to} className="row" style={{ borderTop: i === 0 ? 0 : undefined, minHeight: 52 }}>
          <span className={`ricon sm ${t.tone}`} aria-hidden="true">
            <Icon name={t.icon} size={16} />
          </span>
          <span style={{ minWidth: 0, flex: 1 }}>
            <span className="k" style={{ display: 'block' }}>
              {t.k}
            </span>
            <span className="trunc" style={{ display: 'block', fontSize: 14, marginTop: 2 }}>
              {t.text}
            </span>
          </span>
          <Icon name="right" size={16} color="var(--muted)" />
        </Link>
      ))}
    </section>
  );
}
