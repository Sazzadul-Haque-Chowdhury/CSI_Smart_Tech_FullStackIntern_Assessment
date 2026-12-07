export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];
export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];
export type Color = 'GREEN' | 'YELLOW' | 'RED';
export type Signals = Record<Direction, Color>;
export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
export type SimBehavior = 'AUTO_ACK' | 'MANUAL' | 'NACK' | 'OFFLINE';

export interface JunctionView {
  id: string;
  name: string;
  version: number;
  server_time: string;
  mode: Mode;
  phase: 'GREEN' | 'YELLOW' | 'ALL_RED';
  active_group: 'NS' | 'EW' | null;
  phase_started_at: string;
  phase_min_ends_at: string;
  desired_signals: Signals;
  actual_signals: Signals;
  in_sync: boolean;
  controller_status: string;
  pending_command: { command_id: string; signals: Signals; sent_at: string; deadline: string } | null;
  queues: Record<Direction, { count: number; vehicles: { vehicle_id: string; vehicle_type: VehicleType; waiting_seconds: number }[] }>;
  scores: Record<'NS' | 'EW', { queueSize: number; priority: number; maxWaitSeconds: number; starvation: number; total: number }>;
  manual: { direction: Direction; group: string; operator_id: string; expires_at: string } | null;
  active_emergency: { vehicle_id: string; direction: Direction } | null;
  degraded_reason: string | null;
  recovery_requested: boolean;
  config: { minGreenMs: number; maxGreenMs: number; ackTimeoutMs: number; manualTtlMs: number };
}

export interface JunctionSummary {
  id: string;
  name: string;
  mode: Mode;
  phase: string;
  controller_status: string;
}

export interface AuditItem {
  id: number;
  at: string;
  event_type: string;
  mode: Mode;
  phase: string;
  direction: Direction | null;
  message: string;
  desired_signals: Signals;
  actual_signals: Signals;
}

export interface SimStatus {
  behavior: SimBehavior;
  ack_delay_ms: number;
  last_command: { command_id: string; answered: string | null } | null;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { headers: { 'Content-Type': 'application/json' }, ...init });
  } catch {
    throw new ApiError(0, 'Backend unreachable');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = Array.isArray(body.message) ? body.message.join('; ') : body.message ?? res.statusText;
    throw new ApiError(res.status, msg);
  }
  return body as T;
}

const post = <T>(path: string, body: unknown) => request<T>(path, { method: 'POST', body: JSON.stringify(body) });

// Per-vehicle monotonic sequence numbers, like a real sensor gateway would keep.
const seq = new Map<string, number>();
const nextSeq = (vehicleId: string) => {
  const n = (seq.get(vehicleId) ?? 0) + 1;
  seq.set(vehicleId, n);
  return n;
};
export const newVehicleId = (type: VehicleType) => `${type.split('_')[0].slice(0, 5)}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

export interface TelemetryResult {
  event_id: string;
  status: string;
  message: string;
}

export const api = {
  listJunctions: () => request<JunctionSummary[]>('/junctions'),
  getJunction: (id: string) => request<JunctionView>(`/junctions/${id}`),
  createJunction: (body: { id: string; name: string; min_green_seconds?: number; max_green_seconds?: number }) =>
    post<JunctionView>('/junctions', body),

  telemetry: (
    junctionId: string,
    eventType: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED',
    vehicleId: string,
    vehicleType: VehicleType,
    direction?: Direction,
    opts: { eventId?: string; sequenceNo?: number } = {},
  ) =>
    post<TelemetryResult>('/telemetry/events', {
      event_id: opts.eventId ?? crypto.randomUUID(),
      junction_id: junctionId,
      event_type: eventType,
      vehicle_id: vehicleId,
      vehicle_type: vehicleType,
      direction,
      sequence_no: opts.sequenceNo ?? nextSeq(vehicleId),
      timestamp: new Date().toISOString(),
    }),

  command: (junctionId: string, body: { type: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC'; direction?: Direction; ttl_seconds?: number }) =>
    post<{ status: string; message: string }>(`/junctions/${junctionId}/commands`, { operator_id: 'console-operator', ...body }),

  history: (junctionId: string, filters: { event_type?: string; direction?: string; mode?: string }, limit = 100) => {
    const q = new URLSearchParams({ limit: String(limit) });
    Object.entries(filters).forEach(([k, v]) => v && q.set(k, v));
    return request<{ total: number; items: AuditItem[] }>(`/junctions/${junctionId}/history?${q}`);
  },

  controllerStatus: (junctionId: string) => request<SimStatus>(`/controller/${junctionId}`),
  setSimulation: (junctionId: string, behavior: SimBehavior) => post<SimStatus>('/controller/simulation', { junction_id: junctionId, behavior }),
  controllerAck: (junctionId: string, response: 'ACK' | 'NACK' | 'OFFLINE', delayMs = 0) =>
    post<{ command_id: string }>('/controller/ack', { junction_id: junctionId, response, delay_ms: delayMs }),
};
