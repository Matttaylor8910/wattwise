import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Icon } from '../components/icons';
import { Spinner } from '../components/ui';
import { int } from '../lib/format';
import { DESKTOP, HISTORY_ONLY, matches } from '../lib/layout';
import { createMap, maplibregl } from '../lib/mapstyle';
import { allBounds, loadRoutes, planYears, usualBounds, type MapRoute, type YearPlan } from '../lib/routes';
import { monthKey, monthLabel, toDate } from '../lib/time';
import { useData, vehicleLabel } from '../state/data';

const PAD = { top: 150, bottom: 190, left: 28, right: 28 };
/** On desktop the filters and totals sit in a side panel, so nothing floats over the map. */
const PAD_WIDE = { top: 56, bottom: 56, left: 56, right: 56 };
const layerId = (vin: string, year: number) => `routes-${vin}-${year}`;

type View = 'usual' | 'everywhere';

export default function MapPage() {
  const { vehicles, vehicle, vehiclesLoading, fmt, tz } = useData();
  const host = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [mapReady, setMapReady] = useState(false);
  /** 'all' or a VIN. Opens on every active vehicle; a sold one joins when "All" is chosen. */
  const [who, setWho] = useState<string>('all');
  const [year, setYear] = useState<number | 'all'>('all');
  const view: View = 'everywhere';
  const [loaded, setLoaded] = useState<{ plan: YearPlan; routes: MapRoute[] }[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number; failed: boolean }>({ done: 0, total: 0, failed: false });
  const [picked, setPicked] = useState<MapRoute | null>(null);
  const added = useRef(new Set<string>());
  /** True when the next batch of visible routes should set the camera (first paint, or a filter just changed). */
  const needFrame = useRef(true);
  const [planned, setPlanned] = useState(false);
  const vinKey = vehicles.map((v) => v.vin).join(',');

  /* ----- the map itself ----- */
  useEffect(() => {
    if (!host.current) return;
    const dispose = createMap(host.current, { center: [-98, 39], zoom: 3, minZoom: 2, maxZoom: 17 }, (map) => {
      mapRef.current = map;
      map.addSource('picked', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({ id: 'picked-glow', type: 'line', source: 'picked', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#C8F135', 'line-width': 12, 'line-opacity': 0.25, 'line-blur': 4 } });
      map.addLayer({ id: 'picked', type: 'line', source: 'picked', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#F3F1EA', 'line-width': 3 } });
      setMapReady(true);
    });
    return () => {
      mapRef.current = null;
      added.current.clear();
      setMapReady(false);
      dispose();
    };
  }, []);

  /* ----- load routes: newest year first, one vehicle-year at a time ----- */
  useEffect(() => {
    if (!vinKey) return;
    let live = true;
    setLoaded([]);
    setPlanned(false);
    setProgress({ done: 0, total: 0, failed: false });
    (async () => {
      const plans: YearPlan[] = [];
      const lists = await Promise.all(vinKey.split(',').map((vin) => planYears(vin).catch(() => [] as YearPlan[])));
      lists.forEach((l) => plans.push(...l));
      // Newest first; within a year, the selected vehicle leads.
      const lead = vehicle?.vin;
      plans.sort((a, b) => b.year - a.year || Number(b.vin === lead) - Number(a.vin === lead));
      if (!live) return;
      setProgress({ done: 0, total: plans.length, failed: false });
      setPlanned(true);
      let failed = false;
      for (const plan of plans) {
        try {
          const routes = await loadRoutes(plan);
          if (!live) return;
          setLoaded((prev) => [...prev, { plan, routes }]);
        } catch (e) {
          console.warn('routes', plan.year, e);
          failed = true;
        }
        if (!live) return;
        setProgress((p) => ({ ...p, done: p.done + 1, failed }));
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vinKey]);

  /* ----- draw: one source and layer per vehicle-year, so filters are just visibility ----- */
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    for (const { plan, routes } of loaded) {
      const id = layerId(plan.vin, plan.year);
      if (added.current.has(id) || !routes.length) continue;
      added.current.add(id);
      map.addSource(id, {
        type: 'geojson',
        maxzoom: 13,
        tolerance: 0.5,
        data: {
          type: 'FeatureCollection',
          features: routes.map((r) => ({ type: 'Feature', properties: { id: r.id, est: !!r.est }, geometry: { type: 'LineString', coordinates: r.coords } })),
        },
      });
      map.addLayer(
        {
          id,
          type: 'line',
          source: id,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          // Low opacity: every pass over the same road adds up, so familiar roads glow.
          paint: {
            // Estimated legs are driven once, so they are drawn in blue and more solid.
            'line-color': ['case', ['get', 'est'], '#6FB1FF', '#C8F135'],
            'line-opacity': ['interpolate', ['linear'], ['zoom'], 4, ['case', ['get', 'est'], 0.5, 0.3], 8, ['case', ['get', 'est'], 0.45, 0.16], 11, ['case', ['get', 'est'], 0.45, 0.12], 14, ['case', ['get', 'est'], 0.45, 0.16]],
            'line-width': ['interpolate', ['linear'], ['zoom'], 4, 1, 10, 1.6, 14, 3, 17, 5],
          },
        },
        'picked-glow',
      );
    }
  }, [loaded, mapReady]);

  const visible = useMemo(() => loaded.filter(({ plan }) => (who === 'all' || plan.vin === who) && (year === 'all' || plan.year === year)), [loaded, who, year]);
  const visibleRoutes = useMemo(() => visible.flatMap((v) => v.routes), [visible]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const show = new Set(visible.map(({ plan }) => layerId(plan.vin, plan.year)));
    for (const id of added.current) map.setLayoutProperty(id, 'visibility', show.has(id) ? 'visible' : 'none');
  }, [visible, mapReady, loaded]);

  const frame = useCallback(
    (which: View, animate: boolean) => {
      const map = mapRef.current;
      if (!map || !visibleRoutes.length) return false;
      const b = which === 'usual' ? usualBounds(visibleRoutes) : allBounds(visibleRoutes);
      if (!b) return false;
      map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: matches(DESKTOP) ? PAD_WIDE : PAD, maxZoom: 13.5, duration: animate ? 700 : 0 });
      return true;
    },
    [visibleRoutes],
  );

  // Set the camera once there is something to show, and again whenever a filter changes. Later batches leave it alone.
  const framedOnce = useRef(false);
  useEffect(() => {
    if (!mapReady || !needFrame.current) return;
    if (frame(view, framedOnce.current)) {
      needFrame.current = false;
      framedOnce.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, visibleRoutes]);

  /* ----- tap a route ----- */
  const lookup = useRef(new Map<string, MapRoute>());
  useEffect(() => {
    const m = new Map<string, MapRoute>();
    for (const r of visibleRoutes) m.set(r.id, r);
    lookup.current = m;
  }, [visibleRoutes]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const onClick = (e: maplibregl.MapMouseEvent) => {
      const layers = [...added.current].filter((id) => map.getLayoutProperty(id, 'visibility') !== 'none');
      if (!layers.length) return;
      const r = 10;
      const hits = map.queryRenderedFeatures([[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]], { layers });
      const route = hits.map((h) => lookup.current.get(String(h.properties?.id))).find(Boolean) ?? null;
      setPicked((prev) => {
        if (!route) return null;
        // Tapping the same spot again steps through the routes stacked there.
        if (prev && hits.length > 1) {
          const ids = [...new Set(hits.map((h) => String(h.properties?.id)))];
          const next = ids[(ids.indexOf(prev.id) + 1) % ids.length];
          return lookup.current.get(next) ?? route;
        }
        return route;
      });
    };
    map.on('click', onClick);
    return () => {
      map.off('click', onClick);
    };
  }, [mapReady]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const src = map.getSource('picked') as maplibregl.GeoJSONSource | undefined;
    src?.setData(picked ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: picked.coords } } : { type: 'FeatureCollection', features: [] });
  }, [picked, mapReady]);

  // A picked route that the filters hide is no longer picked.
  useEffect(() => {
    if (picked && !((who === 'all' || picked.vin === who) && (year === 'all' || picked.year === year))) setPicked(null);
  }, [who, year, picked]);

  /* ----- numbers for the card ----- */
  const shownVehicles = vehicles.filter((v) => who === 'all' || v.vin === who);
  const years = useMemo(() => [...new Set(loaded.filter(({ plan }) => who === 'all' || plan.vin === who).map(({ plan }) => plan.year))].sort((a, b) => b - a), [loaded, who]);
  const loading = vehiclesLoading || (!!vinKey && !planned) || progress.done < progress.total;
  const totals = useMemo(() => {
    if (year === 'all') {
      const mi = shownVehicles.reduce((s, v) => s + (v.totals?.distanceMi ?? 0), 0);
      const drives = shownVehicles.reduce((s, v) => s + (v.totals?.driveCount ?? 0), 0);
      const firsts = shownVehicles.map((v) => toDate(v.totals?.firstAt)).filter((d): d is Date => !!d);
      const first = firsts.length ? new Date(Math.min(...firsts.map((d) => d.getTime()))) : null;
      return { mi, drives, when: first ? `since ${monthLabel(monthKey(first, tz))}` : '' };
    }
    const recorded = visibleRoutes.filter((r) => !r.est);
    return { mi: recorded.reduce((s, r) => s + r.mi, 0), drives: recorded.length, when: `in ${year}` };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year, who, vehicles, visibleRoutes, tz]);
  /** Estimated legs between Supercharger stops: drawn in blue, never part of the totals. */
  const est = useMemo(() => {
    const legs = visibleRoutes.filter((r) => r.est);
    return { n: legs.length, mi: legs.reduce((s, r) => s + (r.mi || 0), 0) };
  }, [visibleRoutes]);
  /** Nothing recorded to count, only estimated legs: a car known from its Supercharger bills. */
  const estOnly = est.n > 0 && !totals.drives;

  const pickWho = (v: string) => {
    needFrame.current = true;
    setWho(v);
    if (year !== 'all' && !loaded.some(({ plan }) => (v === 'all' || plan.vin === v) && plan.year === year)) setYear('all');
  };
  const pickedVehicle = picked ? vehicles.find((v) => v.vin === picked.vin) : null;
  const nothing = !loading && !visibleRoutes.length;

  return (
    <div className="mappage">
      <div className="mapbox">
        <div ref={host} role="application" aria-label="Map of every recorded route" style={{ position: 'absolute', inset: 0 }} />
      </div>

      <div className="mappanel">
      <div className="floating top">
        <div>
          <div className="between" style={{ minHeight: 44 }}>
            <h1 className="h1">Map</h1>
            {loading && (
              <span className="sub" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Spinner />
                {progress.total ? `Loading routes, ${progress.done} of ${progress.total}` : 'Loading routes'}
              </span>
            )}
          </div>
          <div className="pills" role="group" aria-label="Filters">
            {vehicles.length > 1 && (
              <button className={who === 'all' ? 'chip on' : 'chip'} aria-pressed={who === 'all'} onClick={() => pickWho('all')}>
                All
              </button>
            )}
            {vehicles.map((v) => (
              <button key={v.vin} className={who === v.vin ? 'chip on' : 'chip'} aria-pressed={who === v.vin} onClick={() => pickWho(v.vin)}>
                {vehicleLabel(v)}
              </button>
            ))}
            {years.length > 0 && (
              <select
                className="chip"
                style={{ appearance: 'none', paddingRight: 14, color: year === 'all' ? undefined : 'var(--lime)' }}
                aria-label="Year"
                value={String(year)}
                onChange={(e) => {
                  needFrame.current = true;
                  setYear(e.target.value === 'all' ? 'all' : Number(e.target.value));
                }}
              >
                <option value="all">All years</option>
                {years.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      </div>

      <div className="floating bottom">
        <div className="col" style={{ gap: 10 }}>
          {picked ? (
            <div className="glass between" style={{ padding: 14 }} role="status">
              <div style={{ minWidth: 0 }}>
                <div className="k">
                  {pickedVehicle ? vehicleLabel(pickedVehicle) : 'Drive'}, {monthLabel(picked.month)}
                </div>
                {picked.est && <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>Estimated route between two Supercharger stops</div>}
                <div className="n" style={{ fontSize: 22, marginTop: 4 }}>
                  {fmt.trip(picked.mi)}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flex: 'none' }}>
                {!picked.est && (
                  <Link className="btn primary small" to={`/drives/${picked.vin}/${picked.id}`}>
                    Open drive
                  </Link>
                )}
                <button className="iconbtn" aria-label="Clear selection" onClick={() => setPicked(null)}>
                  <Icon name="close" />
                </button>
              </div>
            </div>
          ) : (
            <div className="glass col" style={{ padding: 14, gap: 10 }}>
              {nothing ? (
                <>
                  <div className="n" style={{ fontSize: 18 }}>
                    {progress.failed ? "Couldn't load routes" : 'No routes yet'}
                  </div>
                  <div className="sub" style={{ lineHeight: 1.45 }}>
                    {progress.failed
                      ? 'Check your connection and open the map again.'
                      : shownVehicles.length === 1 && shownVehicles[0].historyOnly
                        ? `${HISTORY_ONLY}, and no routes between them have been estimated yet.`
                        : 'Every drive is drawn here once it has been imported or recorded.'}
                  </div>
                </>
              ) : (
                <>
                  <div className="between" style={{ alignItems: 'flex-end' }}>
                    <div style={{ display: 'flex', gap: 22 }}>
                      <div>
                        <div className="n" style={{ fontSize: 26 }}>
                          {estOnly ? `~${fmt.dist(est.mi)}` : fmt.dist(totals.mi)}
                        </div>
                        <div className="sub">{estOnly ? `estimated ${fmt.dU}` : fmt.km ? 'kilometers' : 'miles'}</div>
                      </div>
                      <div>
                        <div className="n" style={{ fontSize: 26 }}>
                          {int(estOnly ? est.n : totals.drives)}
                        </div>
                        <div className="sub">{estOnly ? (est.n === 1 ? 'leg' : 'legs') : 'drives'}</div>
                      </div>
                    </div>
                    <div className="sub" style={{ textAlign: 'right' }}>
                      {totals.when}
                    </div>
                  </div>
                  {!estOnly && (
                    <div className="sub" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span aria-hidden="true" style={{ width: 44, height: 4, borderRadius: 2, flex: 'none', background: 'linear-gradient(90deg, rgba(200,241,53,0.25), #C8F135)' }} />
                      Brighter roads are driven more often. Tap a route to open it.
                    </div>
                  )}
                  {est.n > 0 && (
                    <div className="sub" style={{ display: 'flex', alignItems: 'center', gap: 8, lineHeight: 1.4 }}>
                      <span aria-hidden="true" style={{ width: 44, height: 4, borderRadius: 2, flex: 'none', background: '#6FB1FF' }} />
                      {estOnly ? 'Estimated between Supercharger stops. No drives were recorded for this car.' : `Blue is estimated between Supercharger stops${est.n ? `, ${int(est.n)} ${est.n === 1 ? 'leg' : 'legs'}` : ''}, and not in the totals.`}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
      </div>
    </div>
  );
}
