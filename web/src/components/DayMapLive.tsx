import { useEffect, useRef, useState } from 'react';
import { boundsOf, createMap } from '../lib/mapstyle';

/** The live basemap for a DayMap. Fixed in place: it is a picture of the day, and must not catch scrolling. */
export default function DayMapLive({ lines }: { lines: [number, number][][] }) {
  const host = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (!host.current || !lines.length) return;
    const bounds = boundsOf(lines.flat());
    if (!bounds) return;
    return createMap(host.current, { bounds, fitBoundsOptions: { padding: 26, maxZoom: 14 }, interactive: false }, (map) => {
      map.addSource('day', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: lines.map((coordinates) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } })) },
      });
      map.addLayer({ id: 'day-glow', type: 'line', source: 'day', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#C8F135', 'line-width': 8, 'line-opacity': 0.12 } });
      map.addLayer({ id: 'day', type: 'line', source: 'day', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#C8F135', 'line-width': 2.5 } });
      const last = lines[lines.length - 1];
      map.addSource('day-ends', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [
            { type: 'Feature', properties: { end: 0 }, geometry: { type: 'Point', coordinates: lines[0][0] } },
            { type: 'Feature', properties: { end: 1 }, geometry: { type: 'Point', coordinates: last[last.length - 1] } },
          ],
        },
      });
      map.addLayer({
        id: 'day-ends',
        type: 'circle',
        source: 'day-ends',
        paint: { 'circle-radius': 4.5, 'circle-color': ['case', ['==', ['get', 'end'], 1], '#F3F1EA', '#0C0D0F'], 'circle-stroke-color': '#F3F1EA', 'circle-stroke-width': 2 },
      });
      map.once('idle', () => setShown(true));
    });
  }, [lines]);

  return <div ref={host} className="live" style={{ opacity: shown ? 1 : 0 }} />;
}
