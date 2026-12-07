import { ALL_RED, assertLegalTransition, assertNoConflict, isAllRed, sameSignals, signalsFor } from './signals';
import { pickNextGroup, shouldSwitch } from './scheduler';
import {
  AuditEntry,
  ControllerCommand,
  ControllerStatus,
  DIRECTIONS,
  Direction,
  EngineInput,
  GROUP_OF,
  Group,
  JunctionConfig,
  JunctionState,
  Phase,
  QueuedVehicle,
  SafetyViolation,
  StepOutcome,
  StepResult,
} from './types';

export const DEFAULT_CONFIG: JunctionConfig = {
  yellowMs: 5_000,
  allRedMs: 2_000,
  minGreenMs: 10_000,
  maxGreenMs: 45_000,
  ackTimeoutMs: 3_000,
  manualTtlMs: 120_000,
  starvationMs: 60_000,
};

/** How often a GREEN phase is re-evaluated in AUTOMATIC mode (wait times keep growing). */
export const HEARTBEAT_MS = 1_000;

export function createInitialState(junctionId: string, now: number): JunctionState {
  return {
    junctionId,
    mode: 'AUTOMATIC',
    phase: 'ALL_RED',
    group: null,
    phaseStartedAt: now,
    phaseMinEndsAt: now,
    desiredSignals: { ...ALL_RED },
    actualSignals: { ...ALL_RED },
    pendingCommand: null,
    controllerStatus: 'UNKNOWN',
    queues: { NORTH: [], SOUTH: [], EAST: [], WEST: [] },
    vehicleSeq: {},
    lastGreenAt: { NS: 0, EW: 0 },
    manual: null,
    recoveryRequested: false,
    degradedReason: null,
    commandCounter: 0,
  };
}

/** The earliest-arrived EMERGENCY vehicle across all approaches (deterministic). */
export function activeEmergency(s: JunctionState): (QueuedVehicle & { direction: Direction }) | null {
  let best: (QueuedVehicle & { direction: Direction }) | null = null;
  for (const d of DIRECTIONS) {
    for (const v of s.queues[d]) {
      if (v.vehicleType !== 'EMERGENCY') continue;
      if (!best || v.arrivedAt < best.arrivedAt) best = { ...v, direction: d };
    }
  }
  return best;
}

interface Ctx {
  s: JunctionState;
  now: number;
  cfg: JunctionConfig;
  audit: AuditEntry[];
  commands: ControllerCommand[];
}

/**
 * The engine. Pure: never reads the clock, never does I/O.
 * Every input goes through `step`, which applies the input and then advances
 * the state machine as far as the timers and controller acknowledgements allow.
 */
export function step(prev: JunctionState, input: EngineInput, now: number, cfg: JunctionConfig): StepResult {
  const ctx: Ctx = { s: structuredClone(prev), now, cfg, audit: [], commands: [] };
  const outcome = apply(ctx, input);
  advance(ctx);

  // Belt and braces: these must hold after every single step.
  assertNoConflict(ctx.s.desiredSignals);
  assertNoConflict(ctx.s.actualSignals);
  for (const d of DIRECTIONS) {
    if (ctx.s.queues[d].length < 0) throw new SafetyViolation('negative queue');
  }

  return { state: ctx.s, audit: ctx.audit, commands: ctx.commands, outcome };
}

/** When the runtime should next send a TICK. */
export function nextWakeAt(s: JunctionState, cfg: JunctionConfig, now: number): number {
  const candidates = [now + HEARTBEAT_MS];
  if (s.pendingCommand) candidates.push(s.pendingCommand.deadline);
  if (s.manual) candidates.push(s.manual.expiresAt);
  if (s.phaseMinEndsAt > now) candidates.push(s.phaseMinEndsAt);
  return Math.min(...candidates);
}

// ======================================================================= inputs

function apply(ctx: Ctx, input: EngineInput): StepOutcome {
  const { s, now } = ctx;
  switch (input.type) {
    case 'TICK':
      return ok('tick');

    case 'VEHICLE_ARRIVED': {
      const stale = checkSequence(ctx, input.vehicleId, input.sequenceNo, input.type);
      if (stale) return stale;
      const already = findVehicle(s, input.vehicleId);
      if (already) {
        log(ctx, 'TELEMETRY_IGNORED', `Vehicle ${input.vehicleId} already queued on ${already}`, input.direction, { reason: 'DUPLICATE_ARRIVAL' });
        return { code: 'IGNORED', message: 'vehicle already queued' };
      }
      s.queues[input.direction].push({ vehicleId: input.vehicleId, vehicleType: input.vehicleType, arrivedAt: now });
      log(ctx, 'VEHICLE_ARRIVED', `${input.vehicleType} ${input.vehicleId} arrived on ${input.direction}`, input.direction, {
        vehicleId: input.vehicleId,
        vehicleType: input.vehicleType,
        queueSize: s.queues[input.direction].length,
      });
      if (input.vehicleType === 'EMERGENCY') {
        if (s.mode === 'DEGRADED') {
          log(ctx, 'EMERGENCY_BLOCKED_FAIL_SAFE', `Emergency ${input.vehicleId} on ${input.direction} cannot be served: controller is DEGRADED, holding ALL_RED`, input.direction);
        } else {
          log(ctx, 'EMERGENCY_DETECTED', `Emergency ${input.vehicleId} on ${input.direction}: preempting`, input.direction);
        }
      }
      return ok('vehicle queued');
    }

    case 'VEHICLE_CLEARED': {
      const stale = checkSequence(ctx, input.vehicleId, input.sequenceNo, input.type);
      if (stale) return stale;
      const dir = findVehicle(s, input.vehicleId);
      if (!dir) {
        // Unknown / already cleared / arrived-event not yet received: never decrement below 0.
        log(ctx, 'TELEMETRY_IGNORED', `Clearance for ${input.vehicleId} ignored: vehicle not in any queue`, input.direction ?? null, { reason: 'NOT_QUEUED' });
        return { code: 'IGNORED', message: 'vehicle not queued' };
      }
      s.queues[dir] = s.queues[dir].filter((v) => v.vehicleId !== input.vehicleId);
      log(ctx, 'VEHICLE_CLEARED', `${input.vehicleId} cleared ${dir}`, dir, { vehicleId: input.vehicleId, queueSize: s.queues[dir].length });
      return ok('vehicle cleared');
    }

    case 'MANUAL_GREEN_REQUEST': {
      const group = GROUP_OF[input.direction];
      if (s.mode === 'DEGRADED') {
        log(ctx, 'COMMAND_REJECTED', `Manual green ${input.direction} by ${input.operatorId} rejected: junction DEGRADED`, input.direction);
        return { code: 'REJECTED', message: 'Junction is DEGRADED (fail-safe). Restore the controller and RETURN_TO_AUTOMATIC first.' };
      }
      const em = activeEmergency(s);
      if (em) {
        log(ctx, 'COMMAND_REJECTED', `Manual green ${input.direction} by ${input.operatorId} rejected: emergency ${em.vehicleId} active`, input.direction);
        return { code: 'REJECTED', message: `Emergency vehicle ${em.vehicleId} on ${em.direction} has priority over manual commands.` };
      }
      const ttl = input.ttlMs ?? ctx.cfg.manualTtlMs;
      if (s.manual && s.manual.group !== group) {
        log(ctx, 'MANUAL_SUPERSEDED', `Manual ${s.manual.group} (by ${s.manual.operatorId}) superseded by ${group} (by ${input.operatorId})`, input.direction);
      }
      s.manual = { group, direction: input.direction, operatorId: input.operatorId, requestedAt: now, expiresAt: now + ttl };
      s.mode = 'MANUAL';
      log(ctx, 'MANUAL_GREEN_REQUEST', `Manual green for ${group} (${input.direction}) by ${input.operatorId}, expires in ${Math.round(ttl / 1000)}s`, input.direction, { ttlMs: ttl });
      return ok(`manual green ${group} accepted`);
    }

    case 'RETURN_TO_AUTOMATIC': {
      if (s.mode === 'EMERGENCY') {
        log(ctx, 'COMMAND_REJECTED', `RETURN_TO_AUTOMATIC by ${input.operatorId} rejected: emergency active`);
        return { code: 'REJECTED', message: 'Emergency in progress; the junction returns to AUTOMATIC when the emergency vehicle clears.' };
      }
      if (s.mode === 'DEGRADED') {
        s.recoveryRequested = true;
        log(ctx, 'RECOVERY_REQUESTED', `Operator ${input.operatorId} requested recovery; waiting for controller to confirm ALL_RED`);
        if (!s.pendingCommand) sendCommand(ctx, 'recovery: re-assert ALL_RED');
        return { code: 'RECOVERY_PENDING', message: 'Recovery requested. The junction resumes AUTOMATIC once the controller ACKs ALL_RED.' };
      }
      if (s.mode === 'MANUAL') {
        s.manual = null;
        s.mode = 'AUTOMATIC';
        log(ctx, 'RETURN_TO_AUTOMATIC', `Operator ${input.operatorId} returned junction to AUTOMATIC`);
        return ok('returned to automatic');
      }
      return { code: 'IGNORED', message: 'already AUTOMATIC' };
    }

    case 'CONTROLLER_RESPONSE': {
      const p = s.pendingCommand;
      if (!p || p.commandId !== input.commandId) {
        log(ctx, 'STALE_CONTROLLER_RESPONSE', `${input.response} for ${input.commandId} ignored (not the pending command)`, null, {
          pending: p?.commandId ?? null,
        });
        return { code: 'STALE', message: 'response does not match the pending command' };
      }
      s.pendingCommand = null;
      if (input.response === 'ACK') {
        s.actualSignals = { ...p.signals };
        s.controllerStatus = 'ONLINE';
        log(ctx, 'CONTROLLER_ACK', `Controller confirmed ${input.commandId} after ${now - p.sentAt}ms`);
        if (!sameSignals(s.actualSignals, s.desiredSignals)) {
          enterDegraded(ctx, 'actual state diverged from desired state', 'ONLINE');
        }
        return ok('ack applied');
      }
      const status: ControllerStatus = input.response === 'NACK' ? 'NACKED' : 'OFFLINE';
      if (s.mode === 'DEGRADED') {
        s.controllerStatus = status;
        log(ctx, 'CONTROLLER_FAULT', `Controller ${input.response} for ${input.commandId} while DEGRADED`);
        return ok('fault recorded');
      }
      enterDegraded(ctx, `controller ${input.response} for ${input.commandId}`, status);
      return ok('fault recorded');
    }

    case 'RECOVER': {
      const was = `${s.mode}/${s.phase}${s.group ? ' ' + s.group : ''}`;
      // We do not know what the physical controller shows after a restart.
      // Never resume a GREEN: force ALL_RED with an extended clearance window (yellow + all-red).
      s.pendingCommand = null;
      s.recoveryRequested = false;
      s.phase = 'ALL_RED';
      s.group = null;
      s.phaseStartedAt = now;
      s.phaseMinEndsAt = now + ctx.cfg.yellowMs + ctx.cfg.allRedMs;
      s.desiredSignals = { ...ALL_RED };
      s.controllerStatus = 'UNKNOWN';
      log(ctx, 'RECOVERY_STARTED', `Junction loaded (previous state ${was}). Forcing ALL_RED with extended clearance before any GREEN.`);
      sendCommand(ctx, 'recovery: ALL_RED');
      return ok('recovering');
    }
  }
}

// ======================================================================= progression

function advance(ctx: Ctx): void {
  const { s, now, cfg } = ctx;

  // 1. Controller command timeout -> fail safe.
  if (s.pendingCommand && now >= s.pendingCommand.deadline) {
    const p = s.pendingCommand;
    s.pendingCommand = null;
    if (s.mode === 'DEGRADED') {
      s.controllerStatus = 'TIMEOUT';
      log(ctx, 'CONTROLLER_TIMEOUT', `No response for ${p.commandId} while DEGRADED`);
    } else {
      enterDegraded(ctx, `no ACK for ${p.commandId} within ${cfg.ackTimeoutMs}ms`, 'TIMEOUT');
    }
  }

  // 2. Manual override expiry.
  if (s.manual && now >= s.manual.expiresAt) {
    log(ctx, 'MANUAL_EXPIRED', `Manual override (${s.manual.group}, by ${s.manual.operatorId}) expired`);
    s.manual = null;
    if (s.mode === 'MANUAL') s.mode = 'AUTOMATIC';
  }

  // 3. Mode arbitration: DEGRADED > EMERGENCY > MANUAL > AUTOMATIC.
  if (s.mode === 'DEGRADED') {
    if (s.recoveryRequested && !s.pendingCommand && isAllRed(s.actualSignals) && s.controllerStatus === 'ONLINE') {
      s.mode = 'AUTOMATIC';
      s.recoveryRequested = false;
      s.degradedReason = null;
      s.phaseStartedAt = now;
      s.phaseMinEndsAt = now + cfg.allRedMs;
      log(ctx, 'RECOVERED', 'Controller confirmed ALL_RED; resuming AUTOMATIC');
    } else {
      return; // fail-safe: hold ALL_RED, no phase progression
    }
  }
  const em = activeEmergency(s);
  if (em && s.mode !== 'EMERGENCY') {
    if (s.manual) {
      log(ctx, 'MANUAL_CANCELLED', `Manual override (${s.manual.group}, by ${s.manual.operatorId}) cancelled by emergency ${em.vehicleId}`);
      s.manual = null;
    }
    s.mode = 'EMERGENCY';
    log(ctx, 'MODE_CHANGE', `EMERGENCY mode for ${em.direction} (${em.vehicleId})`, em.direction);
  } else if (!em && s.mode === 'EMERGENCY') {
    s.mode = 'AUTOMATIC';
    log(ctx, 'EMERGENCY_CLEARED', 'All emergency vehicles cleared; returning to AUTOMATIC');
  }

  // 4. Never move to a new phase until the controller has confirmed the previous command.
  if (s.pendingCommand) return;

  const target: Group | null =
    s.mode === 'EMERGENCY' ? GROUP_OF[em!.direction] : s.mode === 'MANUAL' ? s.manual!.group : null;

  switch (s.phase) {
    case 'GREEN': {
      const g = s.group!;
      if (target) {
        // Emergency / manual preempt: skip min-green but never skip yellow/all-red.
        if (target !== g) transition(ctx, 'YELLOW', g, `${s.mode.toLowerCase()} preemption towards ${target}`);
      } else if (now >= s.phaseStartedAt + cfg.minGreenMs) {
        const d = shouldSwitch(s, g, now, cfg);
        if (d.switch) transition(ctx, 'YELLOW', g, d.reason);
      }
      return;
    }
    case 'YELLOW':
      if (now >= s.phaseMinEndsAt) transition(ctx, 'ALL_RED', null, 'yellow elapsed');
      return;
    case 'ALL_RED':
      if (now >= s.phaseMinEndsAt) {
        const next = target ?? pickNextGroup(s, now, cfg);
        transition(ctx, 'GREEN', next, target ? `${s.mode.toLowerCase()} target` : 'scheduler pick');
      }
      return;
  }
}

function transition(ctx: Ctx, to: Phase, group: Group | null, reason: string): void {
  const { s, now, cfg } = ctx;
  assertLegalTransition(s.phase, to);
  if (to === 'GREEN' && !isAllRed(s.actualSignals)) {
    throw new SafetyViolation('GREEN requested while controller has not confirmed ALL_RED');
  }
  const from = `${s.phase}${s.group ? ' ' + s.group : ''}`;
  s.phase = to;
  s.group = group;
  s.phaseStartedAt = now;
  s.phaseMinEndsAt = now + (to === 'YELLOW' ? cfg.yellowMs : to === 'ALL_RED' ? cfg.allRedMs : cfg.minGreenMs);
  if (to === 'GREEN') s.lastGreenAt[group!] = now;
  s.desiredSignals = signalsFor(to, group);
  assertNoConflict(s.desiredSignals);
  log(ctx, 'PHASE_CHANGE', `${from} -> ${to}${group ? ' ' + group : ''} (${reason})`, null, { from, to, group, reason });
  sendCommand(ctx, reason);
}

/**
 * Fail-safe. The controller is not trustworthy, so the only sane command is ALL_RED.
 * This is the single documented exception to GREEN -> YELLOW -> ALL_RED: a stalled
 * or NACKing controller cannot be trusted to run a yellow phase either.
 */
function enterDegraded(ctx: Ctx, reason: string, status: ControllerStatus): void {
  const { s, now } = ctx;
  s.mode = 'DEGRADED';
  s.degradedReason = reason;
  s.controllerStatus = status;
  s.manual = null;
  s.recoveryRequested = false;
  s.phase = 'ALL_RED';
  s.group = null;
  s.phaseStartedAt = now;
  s.phaseMinEndsAt = now + ctx.cfg.allRedMs;
  s.desiredSignals = { ...ALL_RED };
  log(ctx, 'FAIL_SAFE_ENGAGED', `DEGRADED: ${reason}. Commanding ALL_RED.`, null, { reason, status });
  sendCommand(ctx, 'fail-safe ALL_RED');
  // A fault response is final for this command; keep status (sendCommand sets AWAITING_ACK).
  s.controllerStatus = status;
}

function sendCommand(ctx: Ctx, reason: string): void {
  const { s, now, cfg } = ctx;
  s.commandCounter += 1;
  const commandId = `${s.junctionId}-cmd-${s.commandCounter}`;
  s.pendingCommand = { commandId, signals: { ...s.desiredSignals }, sentAt: now, deadline: now + cfg.ackTimeoutMs };
  if (s.mode !== 'DEGRADED') s.controllerStatus = 'AWAITING_ACK';
  ctx.commands.push({ junctionId: s.junctionId, commandId, signals: { ...s.desiredSignals }, sentAt: now });
  log(ctx, 'CONTROLLER_COMMAND', `Sent ${commandId} (${reason})`, null, { commandId, signals: s.desiredSignals });
}

// ======================================================================= helpers

function checkSequence(ctx: Ctx, vehicleId: string, seq: number, type: string): StepOutcome | null {
  const last = ctx.s.vehicleSeq[vehicleId];
  if (last !== undefined && seq <= last) {
    log(ctx, 'TELEMETRY_STALE', `${type} for ${vehicleId} seq ${seq} ignored (already at seq ${last})`, null, { vehicleId, sequenceNo: seq, lastSequenceNo: last });
    return { code: 'STALE', message: `sequence_no ${seq} <= last seen ${last}` };
  }
  ctx.s.vehicleSeq[vehicleId] = seq;
  return null;
}

function findVehicle(s: JunctionState, vehicleId: string): Direction | null {
  for (const d of DIRECTIONS) if (s.queues[d].some((v) => v.vehicleId === vehicleId)) return d;
  return null;
}

function log(ctx: Ctx, eventType: string, message: string, direction: Direction | null = null, details?: Record<string, unknown>) {
  ctx.audit.push({ eventType, message, direction, details });
}

function ok(message: string): StepOutcome {
  return { code: 'APPLIED', message };
}
