/**
 * Firestore storage size of a value, per the documented rules: strings are UTF-8
 * bytes + 1, numbers and timestamps 8, booleans and null 1, maps and arrays the sum
 * of their parts (map keys count as strings). Good enough to stay far below 1 MiB.
 */
export function valueSize(v: unknown): number {
  if (v === null || typeof v === 'boolean') return 1;
  if (typeof v === 'number') return 8;
  if (typeof v === 'string') return Buffer.byteLength(v, 'utf8') + 1;
  if (v instanceof Date) return 8;
  if (Array.isArray(v)) {
    let t = 0;
    for (const x of v) t += valueSize(x);
    return t;
  }
  if (typeof v === 'object') {
    let t = 0;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === undefined) continue;
      t += Buffer.byteLength(k, 'utf8') + 1 + valueSize(x);
    }
    return t;
  }
  throw new Error(`unsupported value type ${typeof v}`);
}

/** Document size: the name (each path segment as a string, plus 16) plus the fields, plus 32. */
export function docSize(path: string, data: Record<string, unknown>): number {
  let name = 16;
  for (const seg of path.split('/')) name += Buffer.byteLength(seg, 'utf8') + 1;
  return name + valueSize(data) + 32;
}
