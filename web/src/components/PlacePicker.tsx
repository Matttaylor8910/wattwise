import type { Feature, FeatureCollection } from 'geojson';
import { useEffect, useRef } from 'react';
import { createMap, maplibregl } from '../lib/mapstyle';

interface Props {
  lat: number | null;
  lng: number | null;
  radiusM: number;
  /** Where to open when no point is set yet (for example the last route seen), else a continental view. */
  hint?: [number, number] | null;
  onPick: (lat: number, lng: number) => void;
}

function circle(lng: number, lat: number, radiusM: number): Feature {
  const pts: [number, number][] = [];
  const dLat = radiusM / 111320;
  const dLng = radiusM / (111320 * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * Math.PI * 2;
    pts.push([lng + Math.cos(a) * dLng, lat + Math.sin(a) * dLat]);
  }
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [pts] } };
}

const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };

/** A small map: tap to set the point; the circle shows the radius. */
export default function PlacePicker({ lat, lng, radiusM, hint, onPick }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const pick = useRef(onPick);
  pick.current = onPick;
  const latest = useRef({ lat, lng, radiusM });
  latest.current = { lat, lng, radiusM };

  const draw = (map: maplibregl.Map, fly: boolean) => {
    const { lat, lng, radiusM } = latest.current;
    const src = map.getSource('place') as maplibregl.GeoJSONSource | undefined;
    const dot = map.getSource('dot') as maplibregl.GeoJSONSource | undefined;
    if (!src || !dot) return;
    if (lat === null || lng === null) {
      src.setData(EMPTY);
      dot.setData(EMPTY);
      return;
    }
    src.setData(circle(lng, lat, radiusM));
    dot.setData({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [lng, lat] } });
    if (fly) {
      const d = (radiusM / 111320) * 2.2;
      map.fitBounds([[lng - d * 1.4, lat - d], [lng + d * 1.4, lat + d]], { duration: 300, maxZoom: 17 });
    }
  };

  useEffect(() => {
    if (!host.current) return;
    const start = latest.current;
    const center: [number, number] = start.lat !== null && start.lng !== null ? [start.lng, start.lat] : (hint ?? [-98, 39]);
    const zoom = start.lat !== null ? 15 : hint ? 11 : 2.6;
    const dispose = createMap(host.current, { center, zoom }, (map) => {
      mapRef.current = map;
      map.addSource('place', { type: 'geojson', data: EMPTY });
      map.addSource('dot', { type: 'geojson', data: EMPTY });
      map.addLayer({ id: 'place-fill', type: 'fill', source: 'place', paint: { 'fill-color': '#C8F135', 'fill-opacity': 0.14 } });
      map.addLayer({ id: 'place-line', type: 'line', source: 'place', paint: { 'line-color': '#C8F135', 'line-width': 2 } });
      map.addLayer({ id: 'dot', type: 'circle', source: 'dot', paint: { 'circle-radius': 5, 'circle-color': '#C8F135', 'circle-stroke-color': '#0C0D0F', 'circle-stroke-width': 2 } });
      map.on('click', (e) => pick.current(e.lngLat.lat, e.lngLat.lng));
      map.getCanvas().style.cursor = 'crosshair';
      draw(map, true);
    });
    return () => {
      mapRef.current = null;
      dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (mapRef.current) draw(mapRef.current, true);
  }, [lat, lng, radiusM]);

  return (
    <div className="mapbox" style={{ height: 220, borderRadius: 14, border: '1px solid var(--line)' }}>
      <div ref={host} role="application" aria-label="Map. Tap to set the place." style={{ position: 'absolute', inset: 0 }} />
    </div>
  );
}
