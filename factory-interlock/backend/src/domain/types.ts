/**
 * Domain types for the Factory Traffic & Bay Interlock engine.
 *
 * Everything in /domain is framework-agnostic: no NestJS, no TypeORM, no HTTP.
 * The engine is a pure function (state, input, now, config) -> (state, effects),
 * which makes it deterministic and unit-testable without a server or database.
 */

export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** Non-conflicting signal groups. NORTH+SOUTH move together, EAST+WEST move together. */
export type Group = 'NS' | 'EW';
export const GROUPS: Group[] = ['NS', 'EW'];
export const GROUP_OF: Record<Direction, Group> = {
  NORTH: 'NS',
  SOUTH: 'NS',
  EAST: 'EW',
  WEST: 'EW',
};
export const GROUP_DIRECTIONS: Record<Group, Direction[]> = {
  NS: ['NORTH', 'SOUTH'],
  EW: ['EAST', 'WEST'],
};
export const opposite = (g: Group): Group => (g === 'NS' ? 'EW' : 'NS');

export type SignalColor = 'GREEN' | 'YELLOW' | 'RED';
export type Signals = Record<Direction, SignalColor>;

/** Phase of the junction. GREEN/YELLOW always belong to exactly one group; ALL_RED to none. */
export type Phase = 'GREEN' | 'YELLOW' | 'ALL_RED';

export const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'] as const;
export type Mode = (typeof MODES)[number];

export type ControllerStatus = 'ONLINE' | 'AWAITING_ACK' | 'NACKED' | 'OFFLINE' | 'TIMEOUT' | 'UNKNOWN';

/** Priority order: EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE */
export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export interface QueuedVehicle {
  vehicleId: string;
  vehicleType: VehicleType;
  /** Server receive time (ms). Used for wait-time scoring. */
  arrivedAt: number;
}

export interface JunctionConfig {
  /** Fixed by the spec: 5s. Not configurable per junction. */
  yellowMs: number;
  /** Fixed by the spec: 2s. Not configurable per junction. */
  allRedMs: number;
  minGreenMs: number;
  maxGreenMs: number;
  /** A command not ACKed within this window puts the junction into DEGRADED. */
  ackTimeoutMs: number;
  /** Default manual-override lifetime. */
  manualTtlMs: number;
  /** A group whose oldest vehicle has waited this long gets the starvation bonus. */
  starvationMs: number;
}

export interface PendingCommand {
  commandId: string;
  signals: Signals;
  sentAt: number;
  deadline: number;
}

export interface ManualOverride {
  group: Group;
  direction: Direction;
  operatorId: string;
  requestedAt: number;
  expiresAt: number;
}

export interface JunctionState {
  junctionId: string;
  mode: Mode;
  phase: Phase;
  /** Group currently shown GREEN/YELLOW; null during ALL_RED. */
  group: Group | null;
  phaseStartedAt: number;
  /** Earliest time the engine may leave the current phase (yellow/all-red/min-green timers). */
  phaseMinEndsAt: number;
  /** What the engine has commanded. */
  desiredSignals: Signals;
  /** What the controller has confirmed (last ACKed command). */
  actualSignals: Signals;
  pendingCommand: PendingCommand | null;
  controllerStatus: ControllerStatus;
  queues: Record<Direction, QueuedVehicle[]>;
  /** Highest sequence_no seen per vehicle (out-of-order protection). */
  vehicleSeq: Record<string, number>;
  lastGreenAt: Record<Group, number>;
  manual: ManualOverride | null;
  /** Operator asked to leave DEGRADED; resumes once the controller confirms ALL_RED. */
  recoveryRequested: boolean;
  degradedReason: string | null;
  commandCounter: number;
}

// ---------------------------------------------------------------- inputs

export type ControllerResponse = 'ACK' | 'NACK' | 'OFFLINE';

export type EngineInput =
  | {
      type: 'VEHICLE_ARRIVED';
      vehicleId: string;
      vehicleType: VehicleType;
      direction: Direction;
      sequenceNo: number;
    }
  | {
      type: 'VEHICLE_CLEARED';
      vehicleId: string;
      vehicleType?: VehicleType;
      direction?: Direction;
      sequenceNo: number;
    }
  | { type: 'MANUAL_GREEN_REQUEST'; direction: Direction; operatorId: string; ttlMs?: number }
  | { type: 'RETURN_TO_AUTOMATIC'; operatorId: string }
  | { type: 'CONTROLLER_RESPONSE'; commandId: string; response: ControllerResponse }
  | { type: 'TICK' }
  /** Sent once when a junction is loaded (first boot or after a crash). */
  | { type: 'RECOVER' };

// ---------------------------------------------------------------- outputs

export interface AuditEntry {
  eventType: string;
  message: string;
  direction?: Direction | null;
  details?: Record<string, unknown>;
}

export interface ControllerCommand {
  junctionId: string;
  commandId: string;
  signals: Signals;
  sentAt: number;
}

export type ResultCode =
  | 'APPLIED'
  | 'STALE'
  | 'IGNORED'
  | 'REJECTED'
  | 'RECOVERY_PENDING';

export interface StepOutcome {
  code: ResultCode;
  message: string;
}

export interface StepResult {
  state: JunctionState;
  audit: AuditEntry[];
  commands: ControllerCommand[];
  outcome: StepOutcome;
}

export class SafetyViolation extends Error {
  constructor(message: string) {
    super(`SAFETY VIOLATION: ${message}`);
    this.name = 'SafetyViolation';
  }
}
