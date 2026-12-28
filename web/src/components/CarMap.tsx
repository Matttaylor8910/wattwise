import { useEffect, useRef } from 'react';
import { createMap, maplibregl } from '../lib/mapstyle';

/** Small map of where the car is right now: one dot, colored by what the car is doing. Never shows the numbers. */
export default function CarMap({ lat, lng, color = '#C8F135', label }: { lat: number; lng: number; color?: string; label: string }) {
  const host = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const at = useRef<[number, number]>([lng, lat]);
  at.current = [lng, lat];

  useEffect(() => {
    if (!host.current) return;
    const dispose = createMap(host.current, { center: at.current, zoom: 12.5, minZoom: 3, maxZoom: 16, cooperativeGestures: true }, (map) => {
      mapRef.current = map;
      map.addSource('car', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: at.current } } });
      map.addLayer({ id: 'car-glow', type: 'circle', source: 'car', paint: { 'circle-radius': 22, 'circle-color': color, 'circle-opacity': 0.16, 'circle-blur': 0.4 } });
      map.addLayer({ id: 'car', type: 'circle', source: 'car', paint: { 'circle-radius': 7, 'circle-color': color, 'circle-stroke-color': '#0C0D0F', 'circle-stroke-width': 3 } });
    });
    return () => {
      mapRef.current = null;
      dispose();
    };
    // The color only changes with the car's activity, which is rare: rebuild rather than restyle.
  }, [color]);

  // Follow the car when a new reading moves it.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    (map.getSource('car') as maplibregl.GeoJSONSource | undefined)?.setData({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [lng, lat] } });
    map.easeTo({ center: [lng, lat], duration: 600 });
  }, [lat, lng]);

  return <div ref={host} role="img" aria-label={label} style={{ position: 'absolute', inset: 0 }} />;
}
