import { HBars } from '../../components/insightCharts';
import { Headline, InsightPage, KV, Panel, coverageNote, periodPhrase, type Ctx } from '../../components/insights';
import { ComparisonRows } from '../../components/settings/Comparison';
import { Empty } from '../../components/ui';
import { int, money, moneyRound } from '../../lib/format';
import { co2Text, savings } from '../../lib/savings';
import { useData } from '../../state/data';

function Body({ stats, fmt, year, vehicle }: Ctx) {
  const { settings } = useData();
  const c = settings.comparison;
  const t = stats.totals ?? {};
  const sv = savings(t, c);
  if (!sv) {
    return <Empty title="Nothing to compare yet">Savings need at least one recorded drive {periodPhrase(year)}. They appear once {vehicle.name} has some miles on record.</Empty>;
  }
  const phrase = periodPhrase(year);
  const pct = Math.round(sv.coverage * 100);
  const partial = sv.saved !== null && sv.coverage < 0.995;
  const gasSide = sv.saved !== null ? sv.gasCost * sv.coverage : sv.gasCost;
  const coveredMi = sv.miles * sv.coverage;
  const note = coverageNote(t);
  const ahead = (sv.saved ?? 0) >= 0;
  const co2Ahead = sv.co2SavedKg >= 0;
  const perUnit = fmt.km ? 'km' : 'mile';

  return (
    <>
      {sv.saved !== null ? (
        <Headline
          value={`${partial ? 'about ' : ''}${moneyRound(Math.abs(sv.saved))}`}
          color={ahead ? undefined : 'var(--amber)'}
          label={`${ahead ? 'saved' : 'more than gas would have cost'} against a ${c.mpg} mpg car, ${phrase}`}
          right={{ value: co2Text(Math.abs(sv.co2SavedKg)), label: co2Ahead ? 'CO2 avoided' : 'more CO2', color: co2Ahead ? 'var(--lime)' : 'var(--amber)' }}
        />
      ) : (
        <Headline
          value={moneyRound(sv.gasCost)}
          label={`of gas not bought, ${phrase}`}
          right={{ value: co2Text(Math.abs(sv.co2SavedKg)), label: co2Ahead ? 'CO2 avoided' : 'more CO2', color: co2Ahead ? 'var(--lime)' : 'var(--amber)' }}
        />
      )}

      <Panel
        k="Fuel against charging"
        note={sv.saved !== null ? (partial ? `over ${pct}% of the energy` : `${fmt.dist(sv.miles)} ${fmt.dU}`) : `${fmt.dist(sv.miles)} ${fmt.dU}`}
        how={{ id: 'savings', n: t.driveCount, unit: 'drives', facts: [`${int(sv.gallons)} gallons at $${c.gasPricePerGal.toFixed(2)} for all ${fmt.dist(sv.miles)} ${fmt.dU}: ${money(sv.gasCost)}`, sv.saved !== null ? `Charging cost on record: ${money(sv.chargeCost)}, covering ${pct}% of the energy` : 'No charging cost is on record', partial ? `So the fuel side is scaled to ${pct}% as well: ${money(gasSide)}` : null] }}
      >
        <HBars
          labelWidth={84}
          valueWidth={84}
          rows={[
            { key: 'gas', label: 'Gas car', value: gasSide, text: moneyRound(gasSide), color: 'var(--amber)' },
            ...(sv.saved !== null ? [{ key: 'ev', label: vehicle.name, value: sv.chargeCost, text: moneyRound(sv.chargeCost), color: 'var(--blue)' }] : []),
          ]}
        />
        <div>
          <KV k={`Gas car, per ${perUnit}`}>
            <span className="n">{fmt.centsPer(sv.gasCost, sv.miles)}</span>
          </KV>
          <KV k={`${vehicle.name}, per ${perUnit}`}>{sv.saved !== null && coveredMi > 0 && sv.chargeCost > 0 ? <span className="n">{fmt.centsPer(sv.chargeCost, coveredMi)}</span> : <span className="muted">no data</span>}</KV>
          <KV k="Gas not burned">
            <span className="n">{int(sv.gallons)} gal</span>
          </KV>
        </div>
        {note && (
          <p className="sub" style={{ lineHeight: 1.45 }}>
            {note} {sv.saved !== null ? 'Both bars cover only that share, so like is compared with like.' : (
              <>
                Set a rate for where you charge in Settings and savings will appear.
              </>
            )}
          </p>
        )}
      </Panel>

      <Panel
        k="CO2"
        note={co2Ahead ? `${co2Text(sv.co2SavedKg)} avoided` : `${co2Text(-sv.co2SavedKg)} more`}
        tone={co2Ahead ? undefined : 'var(--amber)'}
        how={{ id: 'co2', n: t.chargeCount, unit: 'charges', facts: [`${int(sv.gallons)} gallons at 8.887 kg each: ${co2Text(sv.co2GasKg)}`, `${int(t.energyAddedKwh ?? 0)} kWh plus ${c.chargeLossPct}% loss, at ${c.gridKgPerKwh} kg per kWh: ${co2Text(sv.co2GridKg)}`] }}
      >
        <HBars
          labelWidth={84}
          valueWidth={84}
          rows={[
            { key: 'gas', label: 'Gas car', value: sv.co2GasKg, text: co2Text(sv.co2GasKg), color: 'var(--amber)', sub: 'tailpipe' },
            { key: 'ev', label: vehicle.name, value: sv.co2GridKg, text: co2Text(sv.co2GridKg), color: 'var(--blue)', sub: 'generation' },
          ]}
        />
        <p className="sub" style={{ lineHeight: 1.45 }}>
          {co2Ahead
            ? `About ${co2Text(sv.co2SavedKg)} less CO2 than burning the fuel, on these assumptions.`
            : `On these assumptions, generating the electricity put out about ${co2Text(-sv.co2SavedKg)} more CO2 than the gas car's tailpipe would have. A cleaner grid figure, or a thirstier comparison car, changes that.`}{' '}
          Tailpipe against generation only: making the car and refining the fuel are left out.
        </p>
      </Panel>

      <section className="section" aria-labelledby="assume-h">
        <h2 className="k" id="assume-h">
          Compared with
        </h2>
        <div className="card">
          <ComparisonRows />
        </div>
        <p className="sub" style={{ lineHeight: 1.45 }}>
          These are yours to change and apply to every car and period. Fuel only: insurance, servicing and tires are not counted on either side.
        </p>
      </section>
    </>
  );
}

export default function Savings() {
  return <InsightPage title="Savings" tracked>{(ctx) => <Body {...ctx} />}</InsightPage>;
}
