/**
 * The commands Wattwise will send to a car, and nothing else.
 *
 * Adding a command is one line in ALLOWED (plus its Tesla endpoint name in
 * commands-proxy/main.go, which keeps its own copy so the service that holds
 * the key refuses anything else even if this code is wrong). The callable,
 * the MCP tools, their input schemas and the docs' table all read this table.
 *
 * Never to be added: unlock, remote start, trunk, frunk, tonneau, anything
 * that moves the car. NEVER below names them so the refusal can say why.
 */
import { COMMANDS } from '../config';
import { cToF, fToC, round } from '../util/units';

/** Which MCP tool a command belongs to. */
export type CommandGroup = 'climate' | 'charging' | 'vehicle';

/** A caller's mistake, in words a person can read: not allowed, or a bad parameter. */
export class CommandRefused extends Error {
  constructor(
    message: string,
    readonly reason: 'not_allowed' | 'invalid_params',
  ) {
    super(message);
    this.name = 'CommandRefused';
  }
}

export type Params = Record<string, unknown>;

/** What a builder may read about the car. Coordinates stay inside the request to Tesla. */
export interface CommandContext {
  lat?: number;
  lng?: number;
}

export interface Built {
  /** The JSON body for Tesla's endpoint. */
  body: Record<string, unknown>;
  /** The parameters as recorded in the audit entry: normalized, and never a location. */
  audit: Record<string, unknown>;
}

/** JSON Schema of one parameter, shared by the docs and the MCP tools. */
export type ParamSchema = { type: string; description: string; enum?: readonly (string | number)[]; minimum?: number; maximum?: number };

export interface CommandSpec {
  /** Tesla's name: POST /api/1/vehicles/{vin}/command/{endpoint}. */
  endpoint: string;
  group: CommandGroup;
  /** Plain words, shown to people. */
  label: string;
  params: Record<string, ParamSchema>;
  build(params: Params, ctx: CommandContext): Built;
}

const invalid = (message: string): CommandRefused => new CommandRefused(message, 'invalid_params');

function bool(p: Params, key: string): boolean {
  if (typeof p[key] !== 'boolean') throw invalid(`${key} must be true or false.`);
  return p[key];
}

function int(p: Params, key: string, min: number, max: number, unit: string): number {
  const v = p[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw invalid(`${key} must be a whole number from ${min} to ${max}${unit}.`);
  }
  return v;
}

const ON = { on: { type: 'boolean', description: 'true to turn it on, false to turn it off.' } } as const;

/** A command with no parameters. */
const plain = (endpoint: string, group: CommandGroup, label: string, body: Record<string, unknown> = {}): CommandSpec => ({
  endpoint,
  group,
  label,
  params: {},
  build: () => ({ body, audit: {} }),
});

/** A command whose only parameter is `on`. */
const toggle = (endpoint: string, group: CommandGroup, label: string): CommandSpec => ({
  endpoint,
  group,
  label,
  params: ON,
  build: (p) => {
    const on = bool(p, 'on');
    return { body: { on }, audit: { on } };
  },
});

/** Tesla's seat_position index for the heater request. */
const SEATS = { driver: 0, passenger: 1, rear_left: 2, rear_center: 4, rear_right: 5 } as const;
type Seat = keyof typeof SEATS;

const TEMP_RANGE =
  `${Math.round(cToF(COMMANDS.tempMinC))} to ${Math.round(cToF(COMMANDS.tempMaxC))} °F ` +
  `(${COMMANDS.tempMinC} to ${COMMANDS.tempMaxC} °C)`;

function setTemperature(p: Params): Built {
  const unit = p.unit === undefined ? 'F' : p.unit;
  if (unit !== 'F' && unit !== 'C') throw invalid('unit must be "F" or "C".');
  const toC = (key: string): number | undefined => {
    const v = p[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isFinite(v)) throw invalid(`${key} must be a number.`);
    // The car works in half degrees Celsius.
    const c = round((unit === 'F' ? fToC(v) : v) * 2) / 2;
    if (c < COMMANDS.tempMinC || c > COMMANDS.tempMaxC) {
      throw invalid(`${key} must be ${TEMP_RANGE}. ${v} °${unit} is outside it${unit === 'F' ? '; for Celsius pass unit "C"' : ''}.`);
    }
    return c;
  };
  const driver = toC('driver');
  const passenger = toC('passenger');
  if (driver === undefined && passenger === undefined) throw invalid('Pass driver, passenger or both.');
  // Tesla's endpoint sets both sides at once; a side left out follows the other.
  const driverC = driver ?? passenger!;
  const passengerC = passenger ?? driver!;
  return { body: { driver_temp: driverC, passenger_temp: passengerC }, audit: { driverC, passengerC } };
}

function seatHeater(p: Params): Built {
  const seat = p.seat;
  if (typeof seat !== 'string' || !Object.hasOwn(SEATS, seat)) throw invalid(`seat must be one of: ${Object.keys(SEATS).join(', ')}.`);
  const level = int(p, 'level', 0, 3, '');
  return { body: { seat_position: SEATS[seat as Seat], level }, audit: { seat, level } };
}

function closeWindows(_p: Params, ctx: CommandContext): Built {
  // Tesla wants the car's position to close windows remotely. It goes to Tesla and nowhere else.
  if (typeof ctx.lat !== 'number' || typeof ctx.lng !== 'number') {
    throw invalid("The car's location is not known yet, and Tesla needs it to close the windows. Refresh the car and try again.");
  }
  return { body: { command: 'close', lat: ctx.lat, lon: ctx.lng }, audit: {} };
}

/** The allowlist. One line per command. */
export const ALLOWED = {
  climate_on: plain('auto_conditioning_start', 'climate', 'Turn climate on'),
  climate_off: plain('auto_conditioning_stop', 'climate', 'Turn climate off'),
  set_temperature: {
    endpoint: 'set_temps',
    group: 'climate',
    label: 'Set the cabin temperature',
    params: {
      driver: { type: 'number', description: `Driver side set point, ${TEMP_RANGE}. If passenger is left out, both sides get this.` },
      passenger: { type: 'number', description: 'Passenger side set point, same range. If driver is left out, both sides get this.' },
      unit: { type: 'string', enum: ['F', 'C'], description: 'Unit of driver and passenger. Default F.' },
    },
    build: setTemperature,
  },
  precondition_max: toggle('set_preconditioning_max', 'climate', 'Max defrost on or off'),
  seat_heater: {
    endpoint: 'remote_seat_heater_request',
    group: 'climate',
    label: 'Set a seat heater',
    params: {
      seat: { type: 'string', enum: Object.keys(SEATS), description: 'Which seat.' },
      level: { type: 'integer', minimum: 0, maximum: 3, description: 'Heat level: 0 off, 1 low, 2 medium, 3 high.' },
    },
    build: seatHeater,
  },
  steering_wheel_heater: toggle('remote_steering_wheel_heater_request', 'climate', 'Steering wheel heater on or off'),
  charge_start: plain('charge_start', 'charging', 'Start charging'),
  charge_stop: plain('charge_stop', 'charging', 'Stop charging'),
  set_charge_limit: {
    endpoint: 'set_charge_limit',
    group: 'charging',
    label: 'Set the charge limit',
    params: { percent: { type: 'integer', minimum: COMMANDS.chargeLimitMin, maximum: COMMANDS.chargeLimitMax, description: 'Charge limit, percent of battery.' } },
    build: (p) => {
      const percent = int(p, 'percent', COMMANDS.chargeLimitMin, COMMANDS.chargeLimitMax, ' percent');
      return { body: { percent }, audit: { percent } };
    },
  },
  set_charging_amps: {
    endpoint: 'set_charging_amps',
    group: 'charging',
    label: 'Set the charging current',
    params: { amps: { type: 'integer', minimum: COMMANDS.ampsMin, maximum: COMMANDS.ampsMax, description: 'AC charging current in amps. The car caps it at what the charger offers.' } },
    build: (p) => {
      const amps = int(p, 'amps', COMMANDS.ampsMin, COMMANDS.ampsMax, ' amps');
      return { body: { charging_amps: amps }, audit: { amps } };
    },
  },
  charge_port_open: plain('charge_port_door_open', 'charging', 'Open the charge port'),
  charge_port_close: plain('charge_port_door_close', 'charging', 'Close the charge port'),
  lock: plain('door_lock', 'vehicle', 'Lock the doors'),
  flash_lights: plain('flash_lights', 'vehicle', 'Flash the lights'),
  honk_horn: plain('honk_horn', 'vehicle', 'Honk the horn'),
  vent_windows: plain('window_control', 'vehicle', 'Vent the windows', { command: 'vent', lat: 0, lon: 0 }),
  close_windows: { endpoint: 'window_control', group: 'vehicle', label: 'Close the windows', params: {}, build: closeWindows },
  sentry_mode: toggle('set_sentry_mode', 'vehicle', 'Sentry Mode on or off'),
} satisfies Record<string, CommandSpec>;

export type CommandName = keyof typeof ALLOWED;
export const COMMAND_NAMES = Object.keys(ALLOWED) as CommandName[];

export function commandsIn(group: CommandGroup): CommandName[] {
  return COMMAND_NAMES.filter((name) => ALLOWED[name].group === group);
}

/** What Wattwise never sends, by any name a caller might try, and why. */
const NEVER: [RegExp, string][] = [
  [/unlock/, 'Wattwise never unlocks a car. Use the Tesla app or your key.'],
  [/remote_?start|start_?drive|keyless|drive|summon|autopark|park|homelink/, 'Wattwise never starts, drives, summons or parks a car, and never opens a garage door.'],
  [/trunk|frunk|tonneau/, 'Wattwise never opens or closes the trunk, the frunk or the tonneau cover.'],
];

const ALLOWED_TEXT = `Commands Wattwise can send: ${COMMAND_NAMES.join(', ')}.`;

export interface Prepared extends Built {
  name: CommandName;
  spec: CommandSpec;
}

/**
 * Checks a request against the allowlist and its parameters against the
 * command, and returns exactly what would be sent. Throws CommandRefused.
 */
export function prepareCommand(command: unknown, params: unknown, ctx: CommandContext = {}): Prepared {
  if (typeof command !== 'string' || command === '') throw new CommandRefused(`command is required. ${ALLOWED_TEXT}`, 'not_allowed');
  // Own keys only: "constructor" and friends are not commands.
  if (!Object.hasOwn(ALLOWED, command)) {
    const shown = command.slice(0, 40).replace(/[^\w-]/g, '?');
    const never = NEVER.find(([pattern]) => pattern.test(command.toLowerCase()));
    throw new CommandRefused(never ? never[1] : `"${shown}" is not a command Wattwise sends. ${ALLOWED_TEXT}`, 'not_allowed');
  }
  const name = command as CommandName;
  const spec: CommandSpec = ALLOWED[name];
  if (params !== undefined && params !== null && (typeof params !== 'object' || Array.isArray(params))) {
    throw invalid('params must be an object.');
  }
  const given = (params ?? {}) as Params;
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(spec.params, key)) {
      const takes = Object.keys(spec.params);
      throw invalid(`${name} does not take "${key.slice(0, 40)}". ${takes.length > 0 ? `It takes: ${takes.join(', ')}.` : 'It takes no parameters.'}`);
    }
  }
  return { name, spec, ...spec.build(given, ctx) };
}

/** A name safe to store and log for a command that was refused: it came from the caller. */
export function safeCommandName(command: unknown): string {
  return typeof command === 'string' ? command.slice(0, 40).replace(/[^\w-]/g, '?') : '(none)';
}
