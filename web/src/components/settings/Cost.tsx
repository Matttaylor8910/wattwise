import { money, int } from '../../lib/format';
import { useDoc } from '../../lib/hooks';
import { dayKey, monthKey, monthLabel } from '../../lib/time';
import type { Usage } from '../../lib/types';
import { useData } from '../../state/data';
import { Sk, Stepper, toast } from '../ui';
import { errorMessage } from '../../lib/firebase';

export default function Cost() {
  const { tz, settings, updateSettings } = useData();
  const now = new Date();
  const month = monthKey(now, tz);
  const { data, loading } = useDoc<Usage>(`usage/${month}`);
  const spent = data?.estTeslaUsd ?? 0;
  const budget = settings.budgetUsd;
  const over = spent > budget;

  const today = Number(dayKey(now, tz).slice(8));
  const daysInMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate();
  const projected = today > 0 ? (spent / today) * daysInMonth : spent;
  const days = Array.from({ length: today }, (_, i) => {
    const key = `${month}-${String(i + 1).padStart(2, '0')}`;
    const d = data?.days?.[key];
    return { key, n: (d?.data ?? 0) + (d?.wakes ?? 0) + (d?.list ?? 0) };
  });
  const maxDay = Math.max(1, ...days.map((d) => d.n));

  const rows: [string, number | undefined, string][] = [
    ['Data requests', data?.teslaDataRequests, 'Reading a car while it is awake'],
    ['Wakes', data?.teslaWakes, 'About 2 cents each. Only when you ask'],
    ['Account checks', data?.teslaListRequests, 'Asking whether each car is awake'],
    ['Commands', data?.teslaCommands, 'A tenth of a cent each. Climate, charging, lock'],
  ];

  return (
    <section className="section" id="cost" aria-labelledby="cost-h">
      <h2 className="k" id="cost-h">
        Running cost, {monthLabel(month, false)}
      </h2>
      <div className="card col" style={{ gap: 12, padding: 14 }}>
        {loading ? (
          <>
            <Sk w={150} h={30} />
            <Sk h={4} />
            <Sk h={60} />
          </>
        ) : (
          <>
            <div className="between" style={{ alignItems: 'flex-end' }}>
              <div>
                <div className="n" style={{ fontSize: 30, color: over ? 'var(--amber)' : undefined }}>
                  {money(spent)}
                </div>
                <div className="sub">of {money(budget)} budget, estimated</div>
              </div>
              {spent > 0 && today < daysInMonth && (
                <div className="sub" style={{ textAlign: 'right' }}>
                  on pace for
                  <br />
                  <span style={{ color: projected > budget ? 'var(--amber)' : 'var(--text)', fontWeight: 600 }}>{money(projected)}</span>
                </div>
              )}
            </div>
            <div className="meter">
              <span style={{ width: `${Math.min(100, budget > 0 ? (spent / budget) * 100 : 0)}%`, background: over ? 'var(--amber)' : undefined }} />
            </div>
            {days.some((d) => d.n > 0) && (
              <div role="img" aria-label="Requests to Tesla each day this month" style={{ display: 'grid', gridTemplateColumns: `repeat(${daysInMonth}, minmax(0, 1fr))`, gap: 2, alignItems: 'end', height: 36 }}>
                {days.map((d) => (
                  <span key={d.key} title={`${d.key}: ${d.n} requests`} style={{ height: d.n ? Math.max(2, (d.n / maxDay) * 36) : 2, background: d.n ? 'var(--blue)' : 'var(--bar)', borderRadius: 2 }} />
                ))}
              </div>
            )}
            <div>
              {rows.map(([name, n, note]) => (
                <div className="set" key={name} style={{ minHeight: 48 }}>
                  <div>
                    <div className="t">{name}</div>
                    <div className="d">{note}</div>
                  </div>
                  <span className="n" style={{ fontSize: 17 }}>
                    {int(n ?? 0)}
                  </span>
                </div>
              ))}
            </div>
            <p className="sub" style={{ lineHeight: 1.45 }}>
              This is what Tesla bills for API use, estimated from the requests Wattwise makes. A sleeping car costs nothing.
            </p>
          </>
        )}
      </div>
      <div className="card">
        <div className="set">
          <div>
            <div className="t">Monthly budget</div>
            <div className="d">The meter on Garage fills against this.</div>
          </div>
          <Stepper label="monthly budget" value={budget} min={1} max={50} format={(v) => `$${v}`} onChange={(v) => updateSettings({ budgetUsd: v }).catch((e) => toast(errorMessage(e)))} />
        </div>
      </div>
    </section>
  );
}
