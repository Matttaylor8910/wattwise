/**
 * Fleet API client. Every request reports itself to a meter so the usage
 * document and the budget guard see exactly what Tesla will bill.
 */
import { TESLA_API_BASE, type TeslaRequestKind } from '../config';
import type { Connectivity, Sample } from '../types';
import { errorText, fetchTransport, type HttpResponse, type Transport } from './http';
import { parseChargingHistory, type BilledSession, type BillingApi } from './billing';
import { normalizeConnectivity, normalizeVehicleData } from './normalize';

export const VEHICLE_DATA_ENDPOINTS =
  'charge_state;climate_state;drive_state;location_data;vehicle_state;vehicle_config';

export interface TokenProvider {
  /** `rejected` is a token Tesla just answered 401 to; the provider must return a different one. */
  getAccessToken(rejected?: string): Promise<string>;
}

/** Called once per HTTP response. `billable` follows Tesla's rule: every status below 500. */
export type Meter = (kind: TeslaRequestKind, billable: boolean) => void;

export interface VehicleSummary {
  vin: string;
  teslaId?: string;
  name?: string;
  state: Connectivity;
  color?: string;
}

export type DataResult =
  | { kind: 'ok'; sample: Sample }
  /** 408: asleep, offline or unreachable. Normal, and billed. */
  | { kind: 'unavailable' }
  | { kind: 'rateLimited'; retryAfterS?: number }
  /** 404 / 412 from the cached endpoint, 403 for a missing scope. */
  | { kind: 'unsupported'; status: number }
  | { kind: 'error'; status: number; message: string };

export class TeslaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterS?: number,
  ) {
    super(message);
    this.name = 'TeslaApiError';
  }
}

/** What the poller needs from Tesla. The fake in the tests implements this. */
export interface TeslaApi {
  listVehicles(): Promise<VehicleSummary[]>;
  vehicleState(vin: string): Promise<Connectivity>;
  vehicleData(vin: string, now: number): Promise<DataResult>;
  vehicleDataCached(vin: string, now: number): Promise<DataResult>;
  wake(vin: string): Promise<Connectivity>;
}

export class TeslaClient implements TeslaApi, BillingApi {
  constructor(
    private readonly tokens: TokenProvider,
    private readonly meter: Meter = () => undefined,
    private readonly transport: Transport = fetchTransport,
    private readonly base: string = TESLA_API_BASE,
  ) {}

  private async call(
    kind: TeslaRequestKind,
    method: 'GET' | 'POST',
    path: string,
    timeoutMs = 15_000,
  ): Promise<HttpResponse> {
    let token = await this.tokens.getAccessToken();
    for (let attempt = 0; ; attempt++) {
      const res = await this.transport({
        method,
        url: `${this.base}${path}`,
        headers: { Authorization: `Bearer ${token}` },
        timeoutMs,
      });
      // A timeout (status 0) may still have reached Tesla; count it to stay on the safe side.
      this.meter(kind, res.status < 500);
      if (res.status === 401 && attempt === 0) {
        token = await this.tokens.getAccessToken(token);
        continue;
      }
      return res;
    }
  }

  async listVehicles(): Promise<VehicleSummary[]> {
    const res = await this.call('list', 'GET', '/api/1/vehicles');
    if (res.status !== 200) {
      throw new TeslaApiError(`vehicle list failed (${res.status}) ${errorText(res.body)}`.trim(), res.status, res.retryAfterS);
    }
    const list = (res.body as { response?: unknown } | undefined)?.response;
    if (!Array.isArray(list)) return [];
    const out: VehicleSummary[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const v = item as Record<string, unknown>;
      if (typeof v.vin !== 'string') continue;
      out.push({
        vin: v.vin,
        teslaId: typeof v.id_s === 'string' ? v.id_s : typeof v.id === 'number' ? String(v.id) : undefined,
        name: typeof v.display_name === 'string' && v.display_name ? v.display_name : undefined,
        state: normalizeConnectivity(v.state),
        color: typeof v.color === 'string' && v.color ? v.color : undefined,
      });
    }
    return out;
  }

  async vehicleState(vin: string): Promise<Connectivity> {
    const res = await this.call('list', 'GET', `/api/1/vehicles/${encodeURIComponent(vin)}`);
    if (res.status !== 200) return 'unknown';
    const v = (res.body as { response?: { state?: unknown } } | undefined)?.response;
    return normalizeConnectivity(v?.state);
  }

  private toResult(res: HttpResponse, now: number, partial: boolean): DataResult {
    if (res.status === 200) {
      const body = (res.body as { response?: unknown } | undefined)?.response;
      if (!body || typeof body !== 'object') {
        return { kind: 'error', status: 200, message: 'empty response' };
      }
      return { kind: 'ok', sample: normalizeVehicleData(body, now, partial) };
    }
    if (res.status === 408) return { kind: 'unavailable' };
    if (res.status === 429) return { kind: 'rateLimited', retryAfterS: res.retryAfterS };
    if (res.status === 404 || res.status === 412 || res.status === 403) {
      return { kind: 'unsupported', status: res.status };
    }
    return { kind: 'error', status: res.status, message: errorText(res.body) };
  }

  async vehicleData(vin: string, now: number): Promise<DataResult> {
    const q = encodeURIComponent(VEHICLE_DATA_ENDPOINTS);
    const res = await this.call('data', 'GET', `/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data?endpoints=${q}`, 20_000);
    return this.toResult(res, now, false);
  }

  async vehicleDataCached(vin: string, now: number): Promise<DataResult> {
    const res = await this.call('cached', 'GET', `/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data_cached`, 10_000);
    return this.toResult(res, now, true);
  }

  /**
   * The account's Supercharger billing history. Metered with the free
   * requests: Tesla lists no per-request price for the charging endpoints
   * (not verified against an invoice).
   */
  async chargingHistory(pageNo: number, pageSize: number): Promise<{ sessions: BilledSession[]; rows: number; total?: number }> {
    const res = await this.call('list', 'GET', `/api/1/dx/charging/history?pageSize=${pageSize}&pageNo=${pageNo}`, 20_000);
    if (res.status !== 200) {
      throw new TeslaApiError(`charging history failed (${res.status}) ${errorText(res.body)}`.trim(), res.status, res.retryAfterS);
    }
    return parseChargingHistory(res.body);
  }

  async wake(vin: string): Promise<Connectivity> {
    const res = await this.call('wake', 'POST', `/api/1/vehicles/${encodeURIComponent(vin)}/wake_up`, 20_000);
    if (res.status === 429) {
      throw new TeslaApiError('wake rate limited', 429, res.retryAfterS);
    }
    if (res.status !== 200) return 'unknown';
    const v = (res.body as { response?: { state?: unknown } } | undefined)?.response;
    return normalizeConnectivity(v?.state);
  }
}
