/**
 * Sends one allowed command to one car, for one person, and writes down what
 * happened. The callable and the MCP tools both end up here, so the rules are
 * in one place:
 *
 *   linked, unsold vehicle  ->  rate limit  ->  allowlist and parameters  ->
 *   spend cap  ->  key paired?  ->  awake? (wake only if asked)  ->  send  ->
 *   one refresh  ->  audit entry
 *
 * Costs (config.ts TESLA_PRICE_USD): a command is $0.001 per signed request
 * (one, plus up to two handshakes when the proxy's session with the car is
 * new) and a wake is $0.02. Both go through the same meter as the poller.
 *
 * Logs carry the command name and the outcome only.
 */
import { randomBytes } from 'node:crypto';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { BUDGET, COMMANDS, TESLA_PRICE_USD } from '../config';
import type { FleetStatus } from '../tesla/client';
import { NotLinkedError } from '../tesla/tokens';
import type { Connectivity } from '../types';
import { ALLOWED, COMMAND_NAMES, CommandRefused, prepareCommand, safeCommandName, type CommandGroup, type ParamSchema } from './allowlist';
import type { CommandSender, SendResult } from './proxy';

export type Outcome =
  | 'sent'
  | 'asleep'
  | 'wake_failed'
  | 'key_not_paired'
  | 'throttled'
  | 'rate_limited'
  | 'rejected'
  | 'tesla_error'
  | 'unavailable';

export interface CommandResult {
  /** True only when the car accepted the command. */
  ok: boolean;
  outcome: Outcome;
  /** What happened, in plain words, ready to show. */
  message: string;
  command: string;
  /** The car's connectivity when the attempt ended. */
  state: Connectivity;
  /** True when a wake was sent (and billed), whether or not the car came online. */
  woke: boolean;
  /** True when the live state was re-read after the command. */
  refreshed: boolean;
  /** Set with key_not_paired: what to open on a phone to add the key. */
  pairingUrl?: string;
  /** Set with rate_limited. */
  retryAfterS?: number;
  /** Id of the entry in vehicles/{vin}/commands. Absent when rate limited. */
  auditId?: string;
}

export interface CommandRequest {
  uid: string;
  role: 'owner' | 'member';
  via: 'app' | 'mcp';
  /** The MCP client's name, when via is 'mcp'. */
  client?: string;
  vin: string;
  command: unknown;
  params?: unknown;
  wake?: boolean;
}

export interface CommandAccess {
  /** undefined: Tesla has not been asked yet, or did not answer. */
  keyPaired?: boolean;
  protocolRequired?: boolean;
  checkedAt?: number;
}

export interface CommandStatus {
  /** True when a command can be sent now: account linked with command scopes, key on the car (or not needed). */
  ready: boolean;
  linked: boolean;
  scopesOk: boolean;
  keyPaired: boolean | null;
  protocolRequired: boolean | null;
  /** Epoch ms of Tesla's answer, or null if there is none yet. */
  checkedAt: number | null;
  pairingUrl: string;
  /** Why not ready, in plain words. Absent when ready. */
  reason?: string;
  /** Last known connectivity from the vehicle document (no request is made for it). */
  state: Connectivity;
  commands: { name: string; group: CommandGroup; label: string; params: Record<string, ParamSchema> }[];
}

/** A request the service will not act on because of the vehicle, in plain words. */
export class VehicleRefused extends Error {
  constructor(
    message: string,
    readonly reason: 'not_found' | 'not_commandable',
  ) {
    super(message);
    this.name = 'VehicleRefused';
  }
}

export interface CommandTesla {
  vehicleState(vin: string): Promise<Connectivity>;
  wake(vin: string): Promise<Connectivity>;
  fleetStatus(vins: string[]): Promise<FleetStatus>;
}

export interface CommandMeter {
  spendUsd(fs: Firestore, now: number, tz: string): Promise<number>;
  flush(fs: Firestore, now: number, tz: string, force?: boolean): Promise<void>;
}

export interface CommandDeps {
  fs: Firestore;
  tesla: CommandTesla;
  sender: CommandSender;
  meter: CommandMeter;
  timezone: () => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Re-reads the car's live state once (the poller's manual refresh). Returns whether a sample was stored. */
  refresh?: (vin: string) => Promise<boolean>;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

const VIN_RE = /^[A-Za-z0-9]{5,32}$/;
const COMMAND_SCOPES = ['vehicle_cmds', 'vehicle_charging_cmds'];
const COMMAND_COST_USD = COMMANDS.assumedRequests * TESLA_PRICE_USD.command;
const PAIR_HELP = `Open ${COMMANDS.pairingUrl} on the phone that has the Tesla app and approve the key, then try again.`;

const conn = (v: unknown): Connectivity => (v === 'online' || v === 'asleep' || v === 'offline' ? v : 'unknown');

export class CommandService {
  private readonly fs: Firestore;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: NonNullable<CommandDeps['log']>;

  constructor(private readonly deps: CommandDeps) {
    this.fs = deps.fs;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = deps.log ?? (() => undefined);
  }

  // ------------------------------------------------------------- readiness

  private async vehicle(vin: string): Promise<FirebaseFirestore.DocumentData> {
    if (typeof vin !== 'string' || !VIN_RE.test(vin)) throw new VehicleRefused('Unknown vehicle.', 'not_found');
    const v = (await this.fs.doc(`vehicles/${vin}`).get()).data();
    if (!v) throw new VehicleRefused('Unknown vehicle.', 'not_found');
    return v;
  }

  /**
   * Whether the car holds the app's key, from the copy on the vehicle document
   * or, when that is older than `maxAgeS`, from Tesla (a free request that
   * never reaches the car). A failed check leaves keyPaired undefined.
   */
  private async access(vin: string, stored: unknown, maxAgeS?: number): Promise<CommandAccess> {
    const s = (stored && typeof stored === 'object' ? stored : {}) as Record<string, unknown>;
    const cached: CommandAccess = {
      keyPaired: typeof s.keyPaired === 'boolean' ? s.keyPaired : undefined,
      protocolRequired: typeof s.protocolRequired === 'boolean' ? s.protocolRequired : undefined,
      checkedAt: s.checkedAt instanceof Timestamp ? s.checkedAt.toMillis() : undefined,
    };
    const ttlS = maxAgeS ?? (cached.keyPaired ? COMMANDS.pairedTtlS : COMMANDS.unpairedTtlS);
    if (cached.keyPaired !== undefined && cached.checkedAt !== undefined && this.now() - cached.checkedAt < ttlS * 1000) return cached;
    let status: FleetStatus;
    try {
      status = await this.deps.tesla.fleetStatus([vin]);
    } catch (err) {
      if (err instanceof NotLinkedError) throw err;
      this.log('command readiness check failed', { error: err instanceof Error ? err.name : 'error' });
      return cached;
    }
    const fresh: CommandAccess = {
      keyPaired: status.paired.includes(vin) ? true : status.unpaired.includes(vin) ? false : undefined,
      protocolRequired: status.info[vin]?.protocolRequired,
      checkedAt: this.now(),
    };
    if (fresh.keyPaired === undefined) return cached;
    await this.saveAccess(vin, fresh);
    return fresh;
  }

  private async saveAccess(vin: string, a: CommandAccess): Promise<void> {
    await this.fs
      .doc(`vehicles/${vin}`)
      .set(
        { commandAccess: { keyPaired: a.keyPaired, ...(a.protocolRequired !== undefined ? { protocolRequired: a.protocolRequired } : {}), checkedAt: Timestamp.fromMillis(a.checkedAt ?? this.now()) } },
        { merge: true },
      )
      .catch(() => undefined);
  }

  /** A car that does not insist on signed commands needs no key; any other needs it paired. */
  private static usable(a: CommandAccess): boolean | undefined {
    if (a.keyPaired === true || a.protocolRequired === false) return true;
    return a.keyPaired === false ? false : undefined;
  }

  /** For the app and the MCP readiness tool. `refresh` asks Tesla again unless it was asked seconds ago. */
  async status(vin: string, refresh = false): Promise<CommandStatus> {
    const v = await this.vehicle(vin);
    const commands = COMMAND_NAMES.map((name) => ({ name, group: ALLOWED[name].group, label: ALLOWED[name].label, params: ALLOWED[name].params as Record<string, ParamSchema> }));
    const base = { pairingUrl: COMMANDS.pairingUrl, state: conn(v.state), commands };
    const none = { scopesOk: false, keyPaired: null, protocolRequired: null, checkedAt: null };
    if (v.sold === true || v.linked !== true) {
      return { ...base, ...none, ready: false, linked: false, reason: 'This vehicle is not linked to the Tesla account, so it cannot take commands.' };
    }
    const auth = (await this.fs.doc('private/teslaAuth').get()).data();
    if (!auth || auth.invalid === true || typeof auth.refreshToken !== 'string') {
      return { ...base, ...none, ready: false, linked: false, reason: 'Link the Tesla account in Settings first.' };
    }
    const scopes: unknown[] = Array.isArray(auth.scopes) ? auth.scopes : [];
    const scopesOk = COMMAND_SCOPES.every((s) => scopes.includes(s));
    let a: CommandAccess = {};
    try {
      a = await this.access(vin, v.commandAccess, refresh ? 10 : undefined);
    } catch (err) {
      if (!(err instanceof NotLinkedError)) throw err;
      return { ...base, ...none, ready: false, linked: false, reason: 'Link the Tesla account in Settings first.' };
    } finally {
      await this.flush();
    }
    const usable = CommandService.usable(a);
    const ready = scopesOk && usable === true;
    const reason = ready
      ? undefined
      : !scopesOk
        ? 'The Tesla link does not include permission to send commands. Unlink and link again in Settings, allowing vehicle commands and charging commands.'
        : usable === false
          ? `This car does not have the Wattwise key yet. ${PAIR_HELP}`
          : 'Tesla did not say whether the key is on the car. Try again in a minute.';
    return {
      ...base,
      ready,
      linked: true,
      scopesOk,
      keyPaired: a.keyPaired ?? null,
      protocolRequired: a.protocolRequired ?? null,
      checkedAt: a.checkedAt ?? null,
      ...(reason ? { reason } : {}),
    };
  }

  // ------------------------------------------------------------ rate limit

  /** Sliding window per person. Returns seconds to wait when over the limit. */
  private async overRate(uid: string): Promise<number | undefined> {
    const ref = this.fs.doc(`private/commandRate_${uid.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128)}`);
    const now = this.now();
    const windowMs = COMMANDS.rateWindowS * 1000;
    return this.fs.runTransaction(async (tx) => {
      const d = (await tx.get(ref)).data();
      const at: number[] = (Array.isArray(d?.at) ? d.at : []).filter((t: unknown): t is number => typeof t === 'number' && now - t < windowMs && t <= now);
      if (at.length >= COMMANDS.rateLimit) return Math.max(1, Math.ceil((at[0]! + windowMs - now) / 1000));
      tx.set(ref, { at: [...at, now] });
      return undefined;
    });
  }

  // ----------------------------------------------------------------- audit

  private async audit(req: CommandRequest, entry: { command: string; params: Record<string, unknown>; outcome: Outcome | 'refused'; detail?: string; woke: boolean }): Promise<string | undefined> {
    const at = this.now();
    const id = `${at}_${randomBytes(4).toString('hex')}`;
    try {
      await this.fs.doc(`vehicles/${req.vin}/commands/${id}`).set({
        at: Timestamp.fromMillis(at),
        uid: req.uid,
        role: req.role,
        via: req.via,
        ...(req.via === 'mcp' && req.client ? { client: req.client.slice(0, 120) } : {}),
        command: entry.command,
        params: entry.params,
        wakeRequested: req.wake === true,
        woke: entry.woke,
        outcome: entry.outcome,
        ...(entry.detail ? { detail: entry.detail.slice(0, 200) } : {}),
      });
      return id;
    } catch (err) {
      this.log('command audit write failed', { error: err instanceof Error ? err.name : 'error' });
      return undefined;
    }
  }

  private async flush(): Promise<void> {
    try {
      await this.deps.meter.flush(this.fs, this.now(), await this.deps.timezone(), true);
    } catch {
      // The counts stay in the meter and are written with the next flush.
    }
  }

  // ------------------------------------------------------------------- run

  /**
   * Throws VehicleRefused (unknown, sold or unlinked vehicle) and
   * CommandRefused (not on the allowlist, bad parameters). Everything else is
   * a CommandResult.
   */
  async run(req: CommandRequest): Promise<CommandResult> {
    const v = await this.vehicle(req.vin);
    if (v.sold === true || v.linked !== true) {
      throw new VehicleRefused('This vehicle is not linked to the Tesla account, so it cannot take commands.', 'not_commandable');
    }

    const result = (outcome: Outcome, message: string, state: Connectivity, extra: Partial<CommandResult> = {}): CommandResult => ({
      ok: outcome === 'sent',
      outcome,
      message,
      command: safeCommandName(req.command),
      state,
      woke: false,
      refreshed: false,
      ...extra,
    });

    const wait = await this.overRate(req.uid);
    if (wait !== undefined) {
      this.log('command', { command: safeCommandName(req.command), outcome: 'rate_limited' });
      return result(
        'rate_limited',
        `Too many commands: at most ${COMMANDS.rateLimit} in ${COMMANDS.rateWindowS / 60} minutes. Nothing was sent. Try again in about ${Math.ceil(wait / 60)} min.`,
        conn(v.state),
        { retryAfterS: wait },
      );
    }

    let prepared;
    try {
      prepared = prepareCommand(req.command, req.params, { lat: v.live?.lat, lng: v.live?.lng });
    } catch (err) {
      if (err instanceof CommandRefused) {
        await this.audit(req, { command: safeCommandName(req.command), params: {}, outcome: 'refused', detail: err.reason, woke: false });
        this.log('command', { command: safeCommandName(req.command), outcome: 'refused' });
      }
      throw err;
    }
    const { name, spec, body } = prepared;
    let state: Connectivity = conn(v.state);
    let woke = false;
    const finish = async (outcome: Outcome, message: string, extra: Partial<CommandResult> = {}, detail?: string): Promise<CommandResult> => {
      await this.flush();
      const auditId = await this.audit(req, { command: name, params: prepared.audit, outcome, detail, woke });
      this.log('command', { command: name, outcome });
      return { ...result(outcome, message, state, extra), command: name, woke, ...(auditId ? { auditId } : {}) };
    };

    try {
      const tz = await this.deps.timezone();
      const spend = await this.deps.meter.spendUsd(this.fs, this.now(), tz);
      if (spend + COMMAND_COST_USD >= BUDGET.manualHardCapUsd) {
        return await finish('throttled', "Nothing was sent: this month's Tesla allowance is nearly used up, so Wattwise has stopped sending commands until next month. The Tesla app still works.");
      }

      // An unpaired key cannot work, so find out before paying for a wake.
      const access = await this.access(req.vin, v.commandAccess);
      if (CommandService.usable(access) === false) {
        return await finish('key_not_paired', `Nothing was sent: this car does not have the Wattwise key yet. ${PAIR_HELP}`, { pairingUrl: COMMANDS.pairingUrl });
      }

      state = await this.deps.tesla.vehicleState(req.vin);
      if (state !== 'online') {
        const how = state === 'asleep' ? 'asleep' : state === 'offline' ? 'offline' : 'not reachable';
        if (req.wake !== true) {
          return await finish('asleep', `The car is ${how}, so nothing was sent and it was not woken. Ask again with wake to wake it first (a wake costs about 2 cents of the Tesla allowance).`);
        }
        if (spend + COMMAND_COST_USD + TESLA_PRICE_USD.wake >= BUDGET.manualHardCapUsd) {
          return await finish('throttled', `The car is ${how} and was not woken: this month's Tesla allowance is nearly used up. Nothing was sent.`);
        }
        woke = true;
        try {
          state = await this.deps.tesla.wake(req.vin);
        } catch {
          state = 'unknown';
        }
        const deadline = this.now() + COMMANDS.wakeTimeoutS * 1000;
        while (state !== 'online' && this.now() < deadline) {
          await this.sleep(COMMANDS.wakePollS * 1000);
          state = await this.deps.tesla.vehicleState(req.vin);
        }
        if (state !== 'online') {
          return await finish('wake_failed', `A wake was sent, but the car did not come online within ${COMMANDS.wakeTimeoutS} seconds, so the command was not sent. It may have no signal. Try again in a minute.`);
        }
      }

      const sent: SendResult = await this.deps.sender.send(req.vin, spec.endpoint, body);
      switch (sent.kind) {
        case 'ok': {
          let refreshed = false;
          if (this.deps.refresh) {
            await this.sleep(COMMANDS.refreshDelayS * 1000);
            refreshed = await this.deps.refresh(req.vin).catch(() => false);
          }
          return await finish('sent', `Sent: ${spec.label.toLowerCase()}.${woke ? ' The car was woken first.' : ''}`, { refreshed });
        }
        case 'rejected':
          return await finish('rejected', `The car received the command and declined it: ${sent.reason}.`, {}, sent.reason);
        case 'not_paired':
          await this.saveAccess(req.vin, { ...access, keyPaired: false, checkedAt: this.now() });
          return await finish('key_not_paired', `The car refused the command because it does not have the Wattwise key. ${PAIR_HELP}`, { pairingUrl: COMMANDS.pairingUrl });
        case 'asleep':
          state = 'asleep';
          return await finish('asleep', 'The car went to sleep or out of reach before the command arrived, so it was not carried out. Try again.');
        case 'unavailable':
          return await finish('unavailable', 'Nothing was sent: the Wattwise command service could not be reached. Try again shortly.', {}, `proxy ${sent.status}`);
        case 'error':
          return await finish('tesla_error', `Tesla did not accept the command${sent.message ? `: ${sent.message}` : ` (status ${sent.status})`}.`, {}, sent.message || `status ${sent.status}`);
      }
    } catch (err) {
      if (err instanceof NotLinkedError) {
        return await finish('tesla_error', 'Nothing was sent: the Tesla account is not linked, or the link has expired. Link it again in Settings.', {}, 'not linked');
      }
      await finish('tesla_error', 'Something went wrong before the command could be confirmed.', {}, err instanceof Error ? err.name : 'error').catch(() => undefined);
      throw err;
    }
  }
}
