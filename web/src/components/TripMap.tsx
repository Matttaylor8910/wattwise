import { useEffect, useMemo, useRef, useState } from 'react';
import { boundsOf, createMap, maplibregl } from '../lib/mapstyle';
import { decodePolyline } from '../lib/polyline';
import { Icon } from './icons';

/** Every drive of one trip on one map, fitted to the whole trip: an open ring where it began, a solid dot where it ended. */
export default function TripMap({ polylines }: { polylines: string[] }) {
  const host = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [big, setBig] = useState(false);
  const lines = useMemo(() => polylines.map((p) => decodePolyline(p)).filter((c) => c.length >= 2), [polylines]);
  const all = useMemo(() => lines.flat(), [lines]);

  useEffect(() => {
    if (!host.current || !lines.length) return;
    const bounds = boundsOf(all);
    if (!bounds) return;
    const dispose = createMap(host.current, { bounds, fitBoundsOptions: { padding: 32, maxZoom: 13 }, cooperativeGestures: false }, (map) => {
      mapRef.current = map;
      map.addSource('trip', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: lines.map((coordinates) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } })) },
      });
      map.addLayer({ id: 'trip-glow', type: 'line', source: 'trip', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#C8F135', 'line-width': 9, 'line-opacity': 0.12 } });
      map.addLayer({ id: 'trip', type: 'line', source: 'trip', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#C8F135', 'line-width': 2.5 } });
      const first = lines[0][0];
      const lastLine = lines[lines.length - 1];
      map.addSource('trip-ends', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [
            { type: 'Feature', properties: { end: 0 }, geometry: { type: 'Point', coordinates: first } },
            { type: 'Feature', properties: { end: 1 }, geometry: { type: 'Point', coordinates: lastLine[lastLine.length - 1] } },
          ],
        },
      });
      map.addLayer({
        id: 'trip-ends',
        type: 'circle',
        source: 'trip-ends',
        paint: { 'circle-radius': 5, 'circle-color': ['case', ['==', ['get', 'end'], 1], '#F3F1EA', '#0C0D0F'], 'circle-stroke-color': '#F3F1EA', 'circle-stroke-width': 2 },
      });
    });
    return () => {
      mapRef.current = null;
      dispose();
    };
  }, [lines, all]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.resize();
    const b = boundsOf(all);
    if (b) map.fitBounds(b, { padding: 32, maxZoom: 13, duration: 0 });
  }, [big, all]);

  if (!lines.length) return null;
  return (
    <div className="card mapbox" style={{ padding: 0, height: big ? 'min(66dvh, 520px)' : 'var(--map-h, 240px)', transition: 'height 0.2s' }}>
      <div ref={host} role="img" aria-label={`Approximate routes of the ${lines.length} ${lines.length === 1 ? 'drive' : 'drives'} on this trip`} style={{ position: 'absolute', inset: 0 }} />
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
