import { useMemo } from 'react';
import { Headline, InsightPage, Panel, RowIcon, Tag, isBare, periodPhrase, type Ctx } from '../../components/insights';
import { Empty, Tile } from '../../components/ui';
import { int } from '../../lib/format';
import { arr, type Region } from '../../lib/statsTypes';
import { dayShort, monthShort } from '../../lib/time';

/* A tile-grid map: one square per state or province, placed roughly where it sits. '.' is a gap. */
const US_ROWS = [
  'AK . . . . . . . . . . ME',
  '. . . . . . . . . . VT NH',
  '. WA ID MT ND MN IL WI MI NY RI MA',
  '. OR NV WY SD IA IN OH PA NJ CT .',
  '. CA UT CO NE MO KY WV VA MD DE .',
  '. . AZ NM KS AR TN NC SC DC . .',
  '. . . . OK LA MS AL GA . . .',
  'HI . . . TX . . . . FL . .',
];
const CA_ROWS = ['. YT NT . NU . . . . . NL PE', '. BC AB SK MB . . ON . QC NB NS'];
const US_SET = new Set(US_ROWS.join(' ').split(' ').filter((c) => c !== '.'));
const CA_SET = new Set(CA_ROWS.join(' ').split(' ').filter((c) => c !== '.'));

/** "US-ID" style key for a region, or null when it is not a US state or Canadian province. */
function tileKey(r: Region): string | null {
  const code = (r.code ?? '').toUpperCase().trim();
  const full = /^(US|CA)[-_ ]([A-Z]{2})$/.exec(code);
  if (full) return (full[1] === 'US' ? US_SET : CA_SET).has(full[2]) ? `${full[1]}-${full[2]}` : null;
  if (/^[A-Z]{2}$/.test(code)) {
    const country = (r.country ?? '').toUpperCase();
    if ((country === 'CA' || country === 'CANADA') && CA_SET.has(code)) return `CA-${code}`;
    if (US_SET.has(code) && country !== 'CA' && country !== 'CANADA') return `US-${code}`;
    if (CA_SET.has(code)) return `CA-${code}`;
  }
  return null;
}

/** "Mar 2022" from a day key. */
/** The short code a region is known by on a license plate or a map: "US-ID" gives "ID". */
const abbr = (code: string | undefined): string | null => {
  const m = /^(?:[A-Z]{2}-)?([A-Z]{2,3})$/.exec(code ?? '');
  return m ? m[1] : null;
};

function monthYear(day: string | undefined): string {
  if (!day || !/^\d{4}-\d{2}/.test(day)) return '';
  return `${monthShort(Number(day.slice(5, 7)))} ${day.slice(0, 4)}`;
}

function countryName(code: string): string {
  if (!/^[A-Za-z]{2}$/.test(code)) return code;
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

function TileMap({ visited }: { visited: Map<string, string> }) {
  const withCanada = [...visited.keys()].some((k) => k.startsWith('CA-'));
  const rows: { country: 'US' | 'CA'; cells: string[] }[] = [
    ...(withCanada ? CA_ROWS.map((r) => ({ country: 'CA' as const, cells: r.split(' ') })) : []),
    ...US_ROWS.map((r) => ({ country: 'US' as const, cells: r.split(' ') })),
  ];
  const names = [...visited.values()];
  return (
    <div className="tilemap" role="img" aria-label={`Tile map of states${withCanada ? ' and provinces' : ''}. Visited: ${names.join(', ')}.`} style={{ gridTemplateColumns: 'repeat(12, minmax(0, 1fr))' }}>
      {rows.flatMap((row, i) =>
        row.cells.map((cell, j) => {
          if (cell === '.') return <span key={`${i}-${j}`} className="gap" />;
          const on = visited.has(`${row.country}-${cell}`);
          return (
            <span key={`${i}-${j}`} className={on ? 'on' : undefined} title={on ? visited.get(`${row.country}-${cell}`) : undefined}>
              {cell}
            </span>
          );
        }),
      )}
    </div>
  );
}

function Body({ c }: { c: Ctx }) {
  const { stats, life, fmt, year } = c;
  const regions = useMemo(
    () =>
      arr(stats.visited?.regions)
        .filter((r) => r.name || r.code)
        .sort((a, b) => (b.drives ?? 0) - (a.drives ?? 0)),
    [stats],
  );
  const countries = arr(stats.visited?.countries).filter(Boolean);
  const destinations = arr(stats.destinations).filter((d) => (d.visits ?? 0) > 0);
  const far = stats.visited?.farthestFromHomeMi;

  const tiles = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of regions) {
      const k = tileKey(r);
      if (k) m.set(k, r.name ?? r.code ?? k);
    }
    return m;
  }, [regions]);

  // In a single year, a region is "new" when the car's first ever drive there fell in that year.
  const firstEver = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of arr(life?.visited?.regions)) if (r.firstDay) m.set(r.code ?? r.name ?? '', r.firstDay);
    return m;
  }, [life]);
  const isNew = (r: Region) => typeof year === 'number' && firstEver.size > 1 && (firstEver.get(r.code ?? r.name ?? '') ?? '').startsWith(String(year));

  if (!regions.length && !destinations.length && far === undefined) {
    return <Empty title="Nowhere on record yet">Regions and destinations are worked out from the routes of recorded drives. None {year === 'all' ? 'have been matched yet' : `were matched ${periodPhrase(year)}`}.</Empty>;
  }

  const maxDrives = Math.max(1, ...regions.map((r) => r.drives ?? 0));
  const maxVisits = Math.max(1, ...destinations.map((d) => d.visits ?? 0));
  const withYear = year === 'all';
  const mainCountry = regions[0]?.country;
  const bare = isBare(c.vehicle, stats);
  const how = { id: 'visited' as const, n: stats.totals?.driveCount, unit: 'drives' };

  return (
    <>
      <Headline
        value={regions.length ? int(regions.length) : '--'}
        unit={regions.length === 1 ? 'region' : 'regions'}
        label={`states and provinces ${bare ? 'charged in' : 'driven in'}, ${periodPhrase(year)}`}
      />

      <div className="grid2">
        <Tile k="Farthest from home" value={far !== undefined ? `${fmt.dist(far)} ${fmt.dU}` : '--'} note={far !== undefined ? 'in a straight line' : bare ? 'not known for this car' : 'needs a home place'} />
        <Tile
          k={countries.length === 1 ? 'Country' : 'Countries'}
          value={countries.length ? (countries.length === 1 ? countryName(countries[0]) : int(countries.length)) : '--'}
          note={countries.length > 1 ? countries.map(countryName).join(', ') : stats.totals?.uniqueCells ? `${int(stats.totals.uniqueCells)} distinct spots on the map` : bare ? 'charged in' : 'driven in'}
        />
      </div>

      {tiles.size > 0 && (
        <Panel k="Where it has been" note={`${tiles.size} of ${tiles.size && [...tiles.keys()].some((k) => k.startsWith('CA-')) ? US_SET.size + CA_SET.size : US_SET.size}`}>
          <TileMap visited={tiles} />
          {tiles.size < regions.length && <p className="sub">{regions.length - tiles.size} more outside this map are in the list below.</p>}
        </Panel>
      )}

      {regions.length > 0 && (
        <Panel k="Regions" note={bare ? 'from Supercharger sessions' : 'by drives'} how={bare ? undefined : how} gap={0}>
          <div className="col" style={{ marginTop: 6 }}>
            {regions.map((r, i) => {
              const n = r.drives ?? 0;
              const when = (d?: string) => (withYear ? monthYear(d) : dayShort(d));
              const span = r.firstDay && r.lastDay ? (when(r.firstDay) === when(r.lastDay) ? when(r.firstDay) : `${when(r.firstDay)} to ${when(r.lastDay)}`) : when(r.firstDay ?? r.lastDay);
              const fresh = isNew(r);
              return (
                <div className="row" key={r.code ?? r.name ?? i} style={i === 0 ? { borderTop: 0 } : undefined}>
                  {abbr(r.code) ? (
                    <span className={`ricon region ${fresh ? 'lime' : i === 0 ? 'blue' : 'plain'}`} aria-hidden="true">
                      {abbr(r.code)}
                    </span>
                  ) : (
                    <RowIcon icon="flag" tone={fresh ? 'lime' : i === 0 ? 'blue' : 'plain'} />
                  )}
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className="t trunc" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="trunc">{r.name ?? r.code}</span>
                      {fresh && <Tag tone="lime">New</Tag>}
                    </span>
                    <span className="sub trunc" style={{ display: 'block' }}>
                      {[r.country && r.country !== mainCountry ? countryName(r.country) : null, span].filter(Boolean).join(', ') || 'dates not recorded'}
                    </span>
                  </span>
                  {!bare && (
                    <span style={{ textAlign: 'right', flex: 'none' }}>
                      <span className="n v">{int(n)}</span>
                      <span className="sub soc">
                        <span className="socbar" aria-hidden="true">
                          <i style={{ left: 0, width: `${Math.max(4, (n / maxDrives) * 100)}%`, background: fresh ? 'var(--lime)' : i === 0 ? 'var(--blue)' : 'var(--muted)' }} />
                        </span>
                        {n === 1 ? 'drive' : 'drives'}
                      </span>
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </Panel>
      )}

      {destinations.length > 0 && (
        <Panel k="Top destinations" note="where drives end" gap={0} how={regions.length ? undefined : how}>
          <div className="col" style={{ marginTop: 6 }}>
            {destinations.map((d, i) => {
              const n = d.visits ?? 0;
              return (
                <div className="row" key={`${d.name ?? 'x'}-${i}`} style={i === 0 ? { borderTop: 0 } : undefined}>
                  <RowIcon icon="pin" tone={d.name ? 'lime' : 'plain'} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className={d.name ? 't trunc' : 't trunc muted'}>{d.name ?? 'Unnamed place'}</span>
                    <span className="sub trunc" style={{ display: 'block' }}>
                      {[d.region, d.lastDay ? `last ${dayShort(d.lastDay, withYear)}` : null].filter(Boolean).join(', ') || 'no details'}
                    </span>
                  </span>
                  <span style={{ textAlign: 'right', flex: 'none' }}>
                    <span className="n v">{int(n)}</span>
                    <span className="sub soc">
                      <span className="socbar" aria-hidden="true">
                        <i style={{ left: 0, width: `${Math.max(4, (n / maxVisits) * 100)}%`, background: d.name ? 'var(--lime)' : 'var(--muted)' }} />
                      </span>
                      {n === 1 ? 'visit' : 'visits'}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
          <p className="sub" style={{ lineHeight: 1.45, marginTop: 12 }}>
            Unnamed places are spots where drives often end that are not saved yet. Name them under Places in Settings.
          </p>
        </Panel>
      )}
    </>
  );
}

export default function Places() {
  return <InsightPage title="Places">{(c) => <Body c={c} />}</InsightPage>;
}
