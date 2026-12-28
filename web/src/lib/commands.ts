import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage, type CommandOutcome, type CommandResult } from './firebase';
import type { Vehicle } from './types';

/** "truck" for the Cybertruck, "car" for everything else: the word the copy uses for this vehicle. */
export const noun = (v: Vehicle): string => (v.model === 'cybertruck' ? 'truck' : 'car');

/** Commands can be offered for this vehicle at all: it is linked, still owned and really tracked. */
export const canCommand = (v: Vehicle | null | undefined): v is Vehicle => !!v && !!v.linked && !v.sold && !v.historyOnly;

export interface CommandNote {
  tone: 'ok' | 'warn';
  text: string;
  outcome?: CommandOutcome;
  /** Seconds until another request will be taken, with `rate_limited`. */
  retryAfterS?: number;
}

export interface Ask {
  kind: 'wake' | 'confirm';
  title: string;
  text: string;
  yes: string;
  go: () => void;
}

interface Request {
  /** Names the control, so it alone shows as pending. */
  key: string;
  command: string;
  params?: Record<string, unknown>;
  /** The value the control should show while the request is out and until the car reports back. */
  hold?: unknown;
  /** Ask first: this one makes noise or opens the car to the weather. */
  confirm?: { title: string; text: string; yes: string };
}

/**
 * Sends commands for one vehicle and holds everything a controls sheet needs to show: which control is
 * pending, the value it should show meanwhile, the question to ask before waking a sleeping car, and
 * the server's answer in its own words. Nothing here ever wakes a car without the person saying so.
 */
export function useCommander(v: Vehicle) {
  const [busy, setBusy] = useState<string | null>(null);
  const [waking, setWaking] = useState(false);
  const [note, setNote] = useState<CommandNote | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [holds, setHolds] = useState<Record<string, unknown>>({});
  const alive = useRef(true);
  const timers = useRef<number[]>([]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      timers.current.forEach((t) => window.clearTimeout(t));
    };
  }, []);

  // A fresh reading from the car replaces whatever was being held for it.
  const seen = v.live?.updatedAt?.toMillis?.();
  useEffect(() => setHolds({}), [seen]);

  const drop = (key: string) =>
    setHolds((h) => {
      const { [key]: _gone, ...rest } = h;
      return rest;
    });

  const run = useCallback(
    async (r: Request, wake: boolean) => {
      setAsk(null);
      setNote(null);
      setBusy(r.key);
      setWaking(wake);
      if (r.hold !== undefined) setHolds((h) => ({ ...h, [r.key]: r.hold }));
      let res: CommandResult | null = null;
      let failure = '';
      try {
        res = await api.vehicleCommand(v.vin, r.command, r.params, wake);
      } catch (e) {
        failure = errorMessage(e);
      }
      if (!alive.current) return;
      setBusy(null);
      setWaking(false);
      if (!res) {
        drop(r.key);
        setNote({ tone: 'warn', text: failure });
        return;
      }
      if (res.outcome === 'sent') {
        // The server re-reads the car after a command; if that reading never lands, let go of the held value.
        timers.current.push(window.setTimeout(() => alive.current && drop(r.key), 12000));
        setNote({ tone: 'ok', text: res.message || 'Sent.', outcome: 'sent' });
        return;
      }
      drop(r.key);
      if (res.outcome === 'asleep' && !wake) {
        setAsk({
          kind: 'wake',
          title: `Wake the ${noun(v)}?`,
          text: `The ${noun(v)} is asleep. Waking it costs about 2 cents and takes up to a minute.`,
          yes: 'Wake and send',
          go: () => void run(r, true),
        });
        return;
      }
      setNote({ tone: 'warn', text: res.message || 'That did not go through.', outcome: res.outcome, retryAfterS: res.retryAfterS });
    },
    [v],
  );

  const send = useCallback(
    (r: Request) => {
      if (busy) return;
      if (r.confirm) setAsk({ kind: 'confirm', ...r.confirm, go: () => void run(r, false) });
      else void run(r, false);
    },
    [busy, run],
  );

  /** The value a control should show: what was just asked for, else what the car last reported. */
  const shown = <T,>(key: string, live: T): T => (key in holds ? (holds[key] as T) : live);

  return { send, busy, waking, note, ask, cancel: () => setAsk(null), clearNote: () => setNote(null), shown };
}

export const retryText = (s: number | undefined): string => {
  if (!s || s <= 0) return '';
  return s < 90 ? `Try again in ${Math.ceil(s)} seconds.` : `Try again in about ${Math.ceil(s / 60)} minutes.`;
};
