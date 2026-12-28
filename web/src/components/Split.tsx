import { Suspense, useEffect, useRef, type ReactNode } from 'react';
import { Outlet, useParams } from 'react-router';
import { useDoc } from '../lib/hooks';
import { DESKTOP, HISTORY_ONLY, useMedia } from '../lib/layout';
import { useData } from '../state/data';
import { Icon, type IconName } from './icons';
import { Sk } from './ui';

/**
 * Master and detail for Drives and Charging. `/drives` is the list and `/drives/:vin/:id` one drive.
 * On a phone or tablet each is a full page, as before. On desktop the list stays on the left with its
 * own scroll and the drive opens on the right, so the same two URLs show both.
 */
export default function Split({ list, sub, icon, title, hint }: { list: ReactNode; sub: 'drives' | 'charges'; icon: IconName; title: string; hint: string }) {
  const { vin, id } = useParams();
  const wide = useMedia(DESKTOP);
  const { vehicles, vehicle, setVin, setYearChoice } = useData();
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  /** The item this screen was opened on (a link from Insights, the map or a notification), if any. */
  const opened = useRef(id ?? null);
  const known = !!vin && vehicles.some((v) => v.vin === vin);

  // Opened on another car's drive: show that car's list beside it.
  useEffect(() => {
    if (wide && vin && known && vehicle && vehicle.vin !== vin) setVin(vin);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wide, vin, id, known]);

  // Opened straight on an item: turn the list to its year, so the row is there to highlight.
  const deep = wide && !!id && opened.current === id;
  const item = useDoc<{ year?: number }>(deep && vin ? `vehicles/${vin}/${sub}/${id}` : null);
  const year = item.data?.year;
  const sameCar = vehicle?.vin === vin;
  useEffect(() => {
    if (!deep || !sameCar || typeof year !== 'number') return;
    setYearChoice(year);
    opened.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deep, sameCar, year]);

  // Bring the highlighted row into view once it has loaded, and start each detail at its top.
  useEffect(() => {
    const el = listRef.current;
    if (detailRef.current) detailRef.current.scrollTop = 0;
    if (!wide || !id || !el) return;
    const reveal = () => {
      const row = el.querySelector('.row.on');
      if (!row) return;
      mo.disconnect();
      const r = row.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      if (r.top < b.top + 8 || r.bottom > b.bottom - 8) row.scrollIntoView({ block: 'center' });
    };
    const mo = new MutationObserver(reveal);
    mo.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    reveal();
    const stop = setTimeout(() => mo.disconnect(), 6000);
    return () => {
      mo.disconnect();
      clearTimeout(stop);
    };
  }, [wide, id]);

  // `narrowcol` is nothing on a phone; on a tablet it keeps rows from running the full width.
  if (!wide) return <div className="narrowcol">{id ? <Outlet /> : list}</div>;

  return (
    <div className="split">
      <div className="split-list" ref={listRef}>
        {list}
      </div>
      <div className="split-detail" ref={detailRef}>
        {id ? (
          <Suspense
            fallback={
              <div className="page" aria-busy="true">
                <Sk w={220} h={34} />
                <Sk h={220} r={14} />
                <Sk h={140} r={14} />
              </div>
            }
          >
            <Outlet />
          </Suspense>
        ) : (
          <div className="split-empty">
            <span className="ricon plain" aria-hidden="true">
              <Icon name={icon} size={20} />
            </span>
            <h2 className="n">{title}</h2>
            <p className="sub">{vehicle?.historyOnly && sub === 'drives' ? `${HISTORY_ONLY}.` : hint}</p>
          </div>
        )}
      </div>
    </div>
  );
}
