import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ColumnKey, Columns, YearStrip, type Col } from '../../components/insightCharts';
import CarArt from '../../components/CarArt';
import { HISTORY_ONLY } from '../../lib/layout';
import { isWheelStyle, setupOn, useFitments, useLook } from '../../lib/look';
import { Count } from '../../lib/motion';
import { How, InsightPage, RowIcon, Tag, coverageNote, isBare, kFact, type Ctx, type Tone } from '../../components/insights';
import { Icon, type IconName } from '../../components/icons';
import { int, money, moneyRound, one } from '../../lib/format';
import { co2Text, savings } from '../../lib/savings';
import { arr, isThin, monthDrives, monthMi, type MonthBucket } from '../../lib/statsTypes';
import { dayKey, dayShort, monthName, monthShort } from '../../lib/time';
import { useData } from '../../state/data';

const KM = 1.609344;

function Num({ value, unit, label }: { value: ReactNode; unit?: string; label: string }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div className="story-num trunc">
        {value}
        {unit && <small> {unit}</small>}
      </div>
      <div className="sub" style={{ marginTop: 4 }}>
        {label}
      </div>
    </div>
  );
}

/** The car as it stood that year: its paint, and whatever was on it when the year ended (or today, for this year). */
function Cover({ vehicle, year, today }: { vehicle: Ctx['vehicle']; year: number; today: string }) {
  const look = useLook(vehicle);
  const { fitments } = useFitments(vehicle.vin);
  const end = `${year}-12-31`;
  const on = setupOn(fitments, end < today ? end : undefined);
  return (
    <div className="story-car" aria-hidden="true">
      <CarArt model={vehicle.model} color={look.color} finish={look.finish} rack={!!on.rack || !!on.tent} tent={!!on.tent} wheels={isWheelStyle(on.wheels?.style) ? on.wheels.style : 'stock'} mode={vehicle.sold || vehicle.historyOnly ? 'muted' : 'parked'} />
    </div>
  );
}

function Moment({ to, icon, tone, k, value, note }: { to?: string; icon: IconName; tone: Tone; k: string; value: ReactNode; note?: ReactNode }) {
  const body = (
    <>
      <RowIcon icon={icon} tone={tone} />
      <span style={{ minWidth: 0, flex: 1 }}>
        <span className="k" style={{ display: 'block' }}>
          {k}
        </span>
        <span className="n" style={{ display: 'block', fontSize: 20, marginTop: 2 }}>
          {value}
        </span>
        {note && (
          <span className="sub trunc" style={{ display: 'block' }}>
            {note}
          </span>
        )}
      </span>
      {to && <Icon name="right" color="var(--muted)" />}
    </>
  );
  return to ? (
    <Link to={to} className="row">
      {body}
    </Link>
  ) : (
    <div className="row">{body}</div>
  );
}

function Story({ stats, life, year, vehicle, vin, fmt, tz, link, years }: Ctx) {
  const { settings } = useData();
  const y = year as number;
  const t = stats.totals ?? {};
  const r = stats.records ?? {};
  const today = dayKey(new Date(), tz);
  const current = String(y) === today.slice(0, 4) && !vehicle.sold;
  const miles = t.distanceMi ?? 0;
  const hours = (t.driveDurationS ?? 0) / 3600;
  const unit = fmt.km ? 'km' : 'mi';
  const wh = (v: number) => int(v / (fmt.km ? KM : 1));
  // Known only from Tesla's bills: the year is told in energy, since no distance was recorded.
  const bare = isBare(vehicle, stats);

  // Month by month. A month with no entry is "no data", never zero.
  const byMonth = new Map<string, MonthBucket>();
  for (const m of arr(stats.byMonth)) if (m.month) byMonth.set(m.month, m);
  const lastMonth = current ? Number(today.slice(5, 7)) : 12;
  const months: Col[] = [];
  let peak: { m: number; mi: number } | null = null;
  for (let m = 1; m <= lastMonth; m++) {
    const b = byMonth.get(`${y}-${String(m).padStart(2, '0')}`);
    const mi = bare ? b?.kwh : monthMi(b);
    if (mi !== undefined && (!peak || mi > peak.mi)) peak = { m, mi };
    if (bare) {
      months.push({ key: String(m), label: monthShort(m)[0], value: mi === undefined ? null : mi, title: mi === undefined ? `${monthName(m)}: no data` : `${monthName(m)}: ${int(mi)} kWh` });
      continue;
    }
    months.push({ key: String(m), label: monthShort(m)[0], value: mi === undefined ? null : fmt.conv(mi), title: mi === undefined ? `${monthName(m)}: no data` : `${monthName(m)}: ${fmt.dist(mi)} ${unit} in ${int(monthDrives(b) ?? 0)} drives` });
  }
  for (const c of months) if (peak && c.key === String(peak.m)) c.color = bare ? 'var(--blue)' : 'var(--lime)';

  // Best and worst month for efficiency, among months with enough drives to mean something.
  const solid = [...byMonth.values()].filter((m) => m.b?.whPerMi !== undefined && !isThin(m.b?.n, 10));
  const best = solid.length > 1 ? solid.reduce((a, b) => (b.b!.whPerMi! < a.b!.whPerMi! ? b : a)) : null;
  const worst = solid.length > 1 ? solid.reduce((a, b) => (b.b!.whPerMi! > a.b!.whPerMi! ? b : a)) : null;
  const monthOf = (m: MonthBucket) => monthName(Number(m.month!.slice(5)));

  // Charging
  const kwh = t.energyAddedKwh ?? 0;
  const topPlace = arr(stats.charging?.topPlaces).find((p) => p.name && (p.kwh ?? 0) > 0);
  const hasCost = (t.costKnownKwh ?? 0) > 0 && (t.cost ?? 0) > 0;
  const sv = savings(t, settings.comparison);

  // Places
  const regions = arr(stats.visited?.regions).filter((x) => x.name);
  const firstSeen = new Map(arr(life?.visited?.regions).map((x) => [x.code ?? x.name, x.firstDay]));
  const fresh = life && years.some((yr) => yr < y) ? regions.filter((x) => firstSeen.get(x.code ?? x.name)?.startsWith(String(y))) : [];

  // Battery over the year, from the lifetime capacity estimates.
  const capPts = arr(life?.capacity?.series).filter((p) => p.day?.startsWith(String(y)) && p.kwh !== undefined);
  const capFrom = capPts[0];
  const capTo = capPts[capPts.length - 1];
  const capChange = capPts.length >= 3 && capFrom.kwh ? ((capTo.kwh! - capFrom.kwh) / capFrom.kwh) * 100 : null;

  // Calendar
  const cal = stats.calendar ?? {};
  const calValues: Record<string, number | undefined> = {};
  for (const [day, v] of Object.entries(cal)) if ((v?.mi ?? 0) > 0 || (v?.n ?? 0) > 0) calValues[day] = Math.max(v.mi ?? 0, 0.5);
  const daysDriven = t.daysDriven ?? Object.keys(calValues).length;
  const yearDays = current ? Math.round((Date.parse(today) - Date.UTC(y, 0, 1)) / 864e5) + 1 : (Date.UTC(y + 1, 0, 1) - Date.UTC(y, 0, 1)) / 864e5;

  const older = years.filter((yr) => yr < y)[0];
  const newer = [...years].reverse().find((yr) => yr > y);
  const yearLink = (yr: number) => `/insights/year?v=${encodeURIComponent(vin)}&y=${yr}`;

  return (
    <div className="story">
      <section className="story-hero depth clear-rail" aria-label={`${y} at a glance`}>
        <div className="yr">{String(y).split('').join(' ')}</div>
        <Cover vehicle={vehicle} year={y} today={today} />
        <div className="huge">
          <Count value={bare ? (t.energyAddedKwh ?? 0) : fmt.conv(miles)} id={`year-${vin}-${y}`} />
          <small> {bare ? 'kWh' : unit}</small>
        </div>
        {bare ? (
          <p style={{ fontSize: 15, lineHeight: 1.45, maxWidth: 440 }}>
            {vehicle.name} took that on at Superchargers in {int(t.chargeCount ?? 0)} {t.chargeCount === 1 ? 'session' : 'sessions'}. {HISTORY_ONLY}, so there are no miles, drives or efficiency for the year.
          </p>
        ) : (
          <p style={{ fontSize: 15, lineHeight: 1.45, maxWidth: 380 }}>
            {vehicle.name} {current ? 'has covered' : 'covered'} that in {int(t.driveCount ?? 0)} {t.driveCount === 1 ? 'drive' : 'drives'}
            {daysDriven ? ` on ${int(daysDriven)} ${daysDriven === 1 ? 'day' : 'days'}` : ''}
            {current ? ' so far' : ''}.
          </p>
        )}
        {miles > 0 && t.odometerDeltaMi !== undefined && t.odometerDeltaMi > miles * 1.03 && (
          <p className="sub" style={{ lineHeight: 1.45 }}>
            The odometer moved {fmt.dist(t.odometerDeltaMi)} {unit}, so about {Math.round((miles / t.odometerDeltaMi) * 100)}% of the driving was recorded.
          </p>
        )}
      </section>

      {!bare && (
      <section className="story-card" aria-label="Time on the road">
        <div className="grid3">
          <Num value={hours >= 10 ? int(hours) : one(hours)} unit="h" label="behind the wheel" />
          <Num value={int(t.driveCount ?? 0)} label="drives" />
          <Num value={int(daysDriven)} label={`of ${int(yearDays)} days`} />
        </div>
        {t.driveCount ? (
          <p className="sub" style={{ lineHeight: 1.45 }}>
            A typical drive was {fmt.dist1(miles / t.driveCount)} {unit} and {Math.round((t.driveDurationS ?? 0) / t.driveCount / 60)} minutes.
            {hours >= 24 ? ` All told, that is ${one(hours / 24)} days of driving.` : ''}
          </p>
        ) : null}
      </section>
      )}

      {months.some((c) => c.value !== null) && (
        <section className="story-card wide" aria-label="Month by month">
          <div className="lead">
            {peak ? (
              <>
                <b style={bare ? { color: 'var(--blue)' } : undefined}>{monthName(peak.m)}</b> was the big month: {bare ? `${int(peak.mi)} kWh` : `${fmt.dist(peak.mi)} ${unit}`}.
              </>
            ) : (
              'Month by month'
            )}
          </div>
          <Columns cols={months} height={96} color={bare ? 'var(--blue)' : undefined} label={bare ? `Energy charged each month of ${y}` : `${fmt.km ? 'Kilometers' : 'Miles'} driven each month of ${y}`} summary={r.busiestWeekMi?.value !== undefined ? `Busiest week: ${fmt.dist(r.busiestWeekMi.value)} ${unit}${r.busiestWeekMi.label ? `, from ${dayShort(r.busiestWeekMi.label)}` : ''}` : undefined} />
          <ColumnKey cols={months} />
        </section>
      )}

      {(r.mostMilesInDay || r.longestDriveMi || r.longestTripMi || stats.visited?.farthestFromHomeMi !== undefined) && (
        <section className="story-card" aria-label="Standout moments" style={{ gap: 4 }}>
          <div className="lead" style={{ marginBottom: 6 }}>
            The days that stood out
          </div>
          {r.mostMilesInDay?.value !== undefined && (
            <Moment
              to={r.mostMilesInDay.day ? `/drives?day=${r.mostMilesInDay.day}` : undefined}
              icon="calendar"
              tone="lime"
              k="Busiest day"
              value={`${fmt.dist(r.mostMilesInDay.value)} ${unit}`}
              note={dayShort(r.mostMilesInDay.day)}
            />
          )}
          {r.longestDriveMi?.value !== undefined && (
            <Moment
              to={r.longestDriveMi.id ? `/drives/${vin}/${r.longestDriveMi.id}` : undefined}
              icon="drives"
              tone="lime"
              k="Longest drive"
              value={`${fmt.dist(r.longestDriveMi.value)} ${unit}`}
              note={dayShort(r.longestDriveMi.day)}
            />
          )}
          {r.longestTripMi?.value !== undefined && (
            <Moment
              to={r.longestTripMi.id ? link(`/insights/trips/${r.longestTripMi.id}`) : undefined}
              icon="map"
              tone="blue"
              k="Longest trip"
              value={`${fmt.dist(r.longestTripMi.value)} ${unit}`}
              note={r.longestTripMi.label ?? dayShort(r.longestTripMi.day)}
            />
          )}
          {stats.visited?.farthestFromHomeMi !== undefined && (
            <Moment icon="pin" tone="plain" k="Farthest from home" value={`${fmt.dist(stats.visited.farthestFromHomeMi)} ${unit}`} note="in a straight line" />
          )}
          {r.longestStreakDays?.value !== undefined && r.longestStreakDays.value > 1 && (
            <Moment icon="flag" tone="amber" k="Longest streak" value={`${int(r.longestStreakDays.value)} days in a row`} note="with at least one drive" />
          )}
        </section>
      )}

      {kwh > 0 && (
        <section className="story-card blue" aria-label="Charging">
          <div className="lead">
            <b>{int(kwh)} kWh</b> went in over {int(t.chargeCount ?? 0)} {t.chargeCount === 1 ? 'session' : 'sessions'}.
          </div>
          <div className="grid3">
            <Num value={hasCost ? moneyRound(t.cost!) : '--'} label={hasCost ? 'spent charging' : 'no cost recorded'} />
            {bare ? (
              <Num value={hasCost ? `${one((t.cost! / Math.max(0.001, t.costKnownKwh ?? 0)) * 100)}¢` : '--'} label="per kWh" />
            ) : (
              <Num value={hasCost && miles > 0 ? fmt.centsPer(t.cost! / Math.max(0.01, (t.costKnownKwh ?? 0) / kwh), miles) : '--'} label={`per ${fmt.km ? 'km' : 'mile'}`} />
            )}
            {bare ? <Num value={int(t.chargeCount ?? 0)} label="Supercharger sessions" /> : <Num value={`${Math.round((((t.ac?.kwh ?? 0) / Math.max(0.001, (t.ac?.kwh ?? 0) + (t.dc?.kwh ?? 0))) * 100))}%`} label="AC, the rest fast" />}
          </div>
          {topPlace && (
            <p style={{ fontSize: 15, lineHeight: 1.45 }}>
              Most of it came from <span style={{ color: 'var(--blue)', fontWeight: 600 }}>{topPlace.name}</span>: {int(topPlace.kwh ?? 0)} kWh over {int(topPlace.count ?? 0)} {topPlace.count === 1 ? 'visit' : 'visits'}
              {topPlace.cost ? `, ${money(topPlace.cost)}` : ''}.
            </p>
          )}
          {coverageNote(t) && (
            <p className="sub" style={{ lineHeight: 1.45 }}>
              {coverageNote(t)}
              {hasCost ? ' Cost per distance is scaled up to cover it.' : ''}
            </p>
          )}
          <Link to={link('/insights/charging')} className="story-link sub">
            Charging habits <Icon name="right" size={16} />
          </Link>
        </section>
      )}

      {sv && (
        <section className="story-card lime" aria-label="Against a gas car">
          <div className="lead">
            {sv.saved !== null ? (
              sv.saved >= 0 ? (
                <>
                  About <b>{moneyRound(sv.saved)}</b> saved against a gas car.
                </>
              ) : (
                <>Charging cost about {moneyRound(-sv.saved)} more than gas would have.</>
              )
            ) : (
              <>
                About <b>{moneyRound(sv.gasCost)}</b> of gas not bought.
              </>
            )}
          </div>
          <div className="grid3">
            <Num value={int(sv.gallons)} unit="gal" label="not burned" />
            <Num value={moneyRound(sv.gasCost)} label="gas would cost" />
            <Num value={co2Text(Math.abs(sv.co2SavedKg))} label={sv.co2SavedKg >= 0 ? 'CO2 avoided' : 'more CO2'} />
          </div>
          <p className="sub" style={{ lineHeight: 1.45 }}>
            Against a car doing {settings.comparison.mpg} mpg with gas at {money(settings.comparison.gasPricePerGal)} a gallon.
            {sv.saved !== null && sv.coverage < 0.995 ? ` Cost is known for ${Math.round(sv.coverage * 100)}% of the energy, so the saving covers that share of the driving.` : ''}
          </p>
          <div className="between" style={{ flexWrap: 'wrap', rowGap: 0 }}>
            <How id="savings" n={t.driveCount} unit="drives" />
            <Link to={link('/insights/savings')} className="sub" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minHeight: 44 }}>
              Change the assumptions <Icon name="right" size={16} />
            </Link>
          </div>
        </section>
      )}

      {(t.netWhPerMi !== undefined || best) && (
        <section className="story-card" aria-label="Efficiency">
          <div className="lead">
            {t.netWhPerMi !== undefined ? (
              <>
                <b>{wh(t.netWhPerMi)} Wh</b> per {fmt.km ? 'km' : 'mile'} while driving
                {t.effPct !== undefined ? `, ${Math.round(t.effPct)}% of rated` : ''}.
              </>
            ) : (
              'Efficiency through the year'
            )}
          </div>
          {best && worst && best !== worst && (
            <div className="grid2">
              <div className="tile" style={{ background: 'var(--surface-2)' }}>
                <div className="k lime">Best month</div>
                <div className="n" style={{ fontSize: 20 }}>
                  {monthOf(best)}
                </div>
                <div className="sub">
                  {wh(best.b!.whPerMi!)} Wh/{unit}
                  {best.b?.avgTempC !== undefined ? `, around ${fmt.temp(best.b.avgTempC)}` : ''}
                </div>
              </div>
              <div className="tile" style={{ background: 'var(--surface-2)' }}>
                <div className="k amber">Hardest month</div>
                <div className="n" style={{ fontSize: 20 }}>
                  {monthOf(worst)}
                </div>
                <div className="sub">
                  {wh(worst.b!.whPerMi!)} Wh/{unit}
                  {worst.b?.avgTempC !== undefined ? `, around ${fmt.temp(worst.b.avgTempC)}` : ''}
                </div>
              </div>
            </div>
          )}
          {best && worst && best !== worst && <p className="sub">Months with fewer than 10 drives are left out of this comparison.</p>}
          <div className="between" style={{ flexWrap: 'wrap', rowGap: 0 }}>
            <How id="netWhPerMi" n={t.driveCount} unit="drives" facts={[kFact(stats)]} />
            <Link to={link('/insights/efficiency')} className="sub" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minHeight: 44 }}>
              More <Icon name="right" size={16} />
            </Link>
          </div>
        </section>
      )}

      {regions.length > 0 && (
        <section className="story-card" aria-label="Places">
          <div className="lead">
            {regions.length === 1 ? (
              <>
                All of it in <b>{regions[0].name}</b>.
              </>
            ) : (
              <>
                <b>{int(regions.length)} regions</b>
                {arr(stats.visited?.countries).length > 1 ? ` across ${arr(stats.visited?.countries).length} countries` : ''}.
              </>
            )}
          </div>
          {regions.length > 1 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {regions.map((x) => (
                <Tag key={x.code ?? x.name} tone={fresh.includes(x) ? 'lime' : undefined}>
                  {x.name}
                  {fresh.includes(x) ? ', new' : ''}
                </Tag>
              ))}
            </div>
          )}
          {fresh.length > 0 && (
            <p className="sub" style={{ lineHeight: 1.45 }}>
              {fresh.length === 1 ? `${fresh[0].name} was new this year.` : `${fresh.length} of them were new this year.`}
            </p>
          )}
          <Link to={link('/insights/places')} className="story-link sub">
            Places <Icon name="right" size={16} />
          </Link>
        </section>
      )}

      {capChange !== null && (
        <section className="story-card" aria-label="Battery over the year">
          <div className="lead">
            {Math.abs(capChange) < 0.5 ? (
              <>The battery held steady.</>
            ) : capChange < 0 ? (
              <>
                The battery gave up about <b style={{ color: 'var(--amber)' }}>{one(Math.abs(capChange))}%</b>.
              </>
            ) : (
              <>The battery estimate rose about {one(capChange)}%.</>
            )}
          </div>
          <div className="grid2">
            <Num value={one(capFrom.kwh!)} unit="kWh" label={`estimate, ${dayShort(capFrom.day)}`} />
            <Num value={one(capTo.kwh!)} unit="kWh" label={`estimate, ${dayShort(capTo.day)}`} />
          </div>
          <p className="sub" style={{ lineHeight: 1.45 }}>
            An estimate from what the car shows after charging, across {capPts.length} two-week periods. Weather and software updates move it by a percent or so either way.
          </p>
          <div className="between" style={{ flexWrap: 'wrap', rowGap: 0 }}>
            <How id="capacity" n={capPts.reduce((a, p) => a + (p.n ?? 0), 0) || undefined} unit="charge readings" facts={[kFact(life)]} />
            <Link to={link('/insights/battery')} className="sub" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minHeight: 44 }}>
              Battery <Icon name="right" size={16} />
            </Link>
          </div>
        </section>
      )}

      {Object.keys(calValues).length > 0 && (
        <section className="story-card wide" aria-label="Every day">
          <div className="lead">
            On the road <b>{int(daysDriven)}</b> of {int(yearDays)} days.
          </div>
          <YearStrip year={y} values={calValues} label={`Days driven in ${y}: ${daysDriven} of ${yearDays}`} />
          <Link to={link('/insights/calendar')} className="story-link sub">
            Open the calendar <Icon name="right" size={16} />
          </Link>
        </section>
      )}

      {(older !== undefined || newer !== undefined) && (
        <div className="between" style={{ paddingTop: 4 }}>
          {older !== undefined ? (
            <Link to={yearLink(older)} className="btn small">
              <Icon name="left" size={18} /> {older}
            </Link>
          ) : (
            <span />
          )}
          {newer !== undefined && (
            <Link to={yearLink(newer)} className="btn small">
              {newer} <Icon name="right" size={18} />
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

export default function YearReview() {
  return (
    <InsightPage title="Year in review" need="year">
      {(ctx) => <Story {...ctx} />}
    </InsightPage>
  );
}
