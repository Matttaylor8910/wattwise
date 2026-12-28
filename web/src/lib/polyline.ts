/** Decodes a Google encoded polyline (precision 5) into [lng, lat] pairs, the order maps want. */
export function decodePolyline(str: string): [number, number][] {
  const out: [number, number][] = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const n = str.length;
  while (i < n) {
    for (let axis = 0; axis < 2; axis++) {
      let result = 0;
      let shift = 0;
      let b: number;
      do {
        if (i >= n) return out;
        b = str.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 0) lat += delta;
      else lng += delta;
    }
    out.push([lng / 1e5, lat / 1e5]);
  }
  return out;
}
