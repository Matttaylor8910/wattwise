import { useEffect, useMemo, useRef, useState } from 'react';
import { boundsOf, createMap, maplibregl } from '../lib/mapstyle';
import { reducedMotion } from '../lib/motion';
import { decodePolyline } from '../lib/polyline';
import { Icon } from './icons';

/** Interactive map of one drive: the route in lime, an open ring at the start and a solid dot at the end. */
export default function DriveMap({ polyline }: { polyline: string }) {
  const host = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [big, setBig] = useState(false);
  const coords = useMemo(() => decodePolyline(polyline), [polyline]);

  useEffect(() => {
    if (!host.current || coords.length < 2) return;
    const bounds = boundsOf(coords);
    if (!bounds) return;
    let raf = 0;
    const dispose = createMap(host.current, { bounds, fitBoundsOptions: { padding: 28, maxZoom: 15 }, cooperativeGestures: false }, (map) => {
      mapRef.current = map;
      const trace = !reducedMotion();
      map.addSource('route', { type: 'geojson', lineMetrics: true, data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } } });
      map.addLayer({ id: 'route-glow', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#C8F135', 'line-width': 9, 'line-opacity': trace ? 0 : 0.15 } });
      map.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#C8F135', 'line-width': 3 } });
      if (trace) {
        // The route draws itself once, start to finish, then the glow settles in under it.
        const upTo = (p: number) => map.setPaintProperty('route', 'line-gradient', ['step', ['line-progress'], '#C8F135', p, 'rgba(200, 241, 53, 0)']);
        upTo(0.001);
        const t0 = performance.now();
        const step = (t: number) => {
          if (mapRef.current !== map) return;
          const p = Math.min(1, (t - t0) / 600);
          if (p < 1) {
            upTo(Math.max(0.001, 1 - Math.pow(1 - p, 2)));
            raf = requestAnimationFrame(step);
          } else {
            map.setPaintProperty('route', 'line-gradient', undefined);
            map.setPaintProperty('route-glow', 'line-opacity', 0.15);
          }
        };
        raf = requestAnimationFrame(step);
      }
      map.addSource('ends', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [
            { type: 'Feature', properties: { end: 0 }, geometry: { type: 'Point', coordinates: coords[0] } },
            { type: 'Feature', properties: { end: 1 }, geometry: { type: 'Point', coordinates: coords[coords.length - 1] } },
          ],
        },
      });
      map.addLayer({
        id: 'ends',
        type: 'circle',
        source: 'ends',
        paint: {
          'circle-radius': 5,
          'circle-color': ['case', ['==', ['get', 'end'], 1], '#F3F1EA', '#0C0D0F'],
          'circle-stroke-color': '#F3F1EA',
          'circle-stroke-width': 2,
        },
      });
    });
    return () => {
      cancelAnimationFrame(raf);
      mapRef.current = null;
      dispose();
    };
  }, [coords]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.resize();
    const b = boundsOf(coords);
    if (b) map.fitBounds(b, { padding: 28, maxZoom: 15, duration: 0 });
  }, [big, coords]);

  if (coords.length < 2) return null;
  return (
    <div className="card mapbox" style={{ padding: 0, height: big ? 'min(62dvh, 460px)' : 'var(--map-h, 200px)', transition: 'height 0.2s' }}>
      <div ref={host} role="img" aria-label="Approximate route of this drive" style={{ position: 'absolute', inset: 0 }} />
      <button
        className="iconbtn glass"
        style={{ position: 'absolute', top: 8, right: 8, color: 'var(--text)', borderRadius: 12 }}
        aria-label={big ? 'Make the map smaller' : 'Make the map bigger'}
        aria-pressed={big}
        onClick={() => setBig((b) => !b)}
      >
        <Icon name="expand" size={18} />
      </button>
    </div>
  );
}
