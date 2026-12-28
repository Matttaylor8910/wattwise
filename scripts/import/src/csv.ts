/** Minimal RFC 4180 parser: quoted fields, doubled quotes, CR/LF, newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
      continue;
    }
    if (c === '"') inQuotes = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export type Rec = Record<string, string>;

/** First row is the header. Rows that are completely empty are skipped. */
export function toRecords(rows: string[][]): Rec[] {
  const header = rows[0];
  if (!header) return [];
  const out: Rec[] = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r]!;
    if (row.length === 1 && row[0] === '') continue;
    const rec: Rec = {};
    for (let c = 0; c < header.length; c++) rec[header[c]!] = row[c] ?? '';
    out.push(rec);
  }
  return out;
}

/** Number or null. Empty strings, `<invalid>` and anything non-finite are null. */
export function num(s: string | undefined): number | null {
  if (s === undefined) return null;
  const t = s.trim();
  if (t === '' || t.startsWith('<')) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** Text or null. Empty strings and `<invalid>` style markers are null. */
export function text(s: string | undefined): string | null {
  if (s === undefined) return null;
  const t = s.trim();
  if (t === '' || t.startsWith('<')) return null;
  return t;
}

/** `YYYY-MM-DD HH:MM:SS` in UTC to epoch milliseconds, or null. */
export function parseUtc(s: string | undefined): number | null {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi, se);
  return Number.isFinite(ms) ? ms : null;
}
