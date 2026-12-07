import { DEFAULT_CONFIG, createInitialState, nextWakeAt, step } from './engine';
import { assertLegalTransition, assertNoConflict } from './signals';
import { scoreGroup } from './scheduler';
import { Direction, EngineInput, JunctionState, Phase, SafetyViolation, StepResult, VehicleType } from './types';

/** Tiny deterministic harness: a fake clock plus an optional auto-ACKing controller. */
class Sim {
  now = 1_000_000;
  state: JunctionState;
  log: StepResult[] = [];
  phases: Phase[] = [];
  autoAck = true;
  private seq = 0;
  private cfg = DEFAULT_CONFIG;

  constructor() {
    this.state = createInitialState('junction-a', this.now);
    this.send({ type: 'RECOVER' });
  }

  send(input: EngineInput): StepResult {
    const r = step(this.state, input, this.now, this.cfg);
    // Every observed phase change must be a legal one (except the two documented
    // fail-safe paths: restart recovery and DEGRADED, which force ALL_RED).
    const failSafe = input.type === 'RECOVER' || r.audit.some((a) => a.eventType === 'FAIL_SAFE_ENGAGED');
    if (r.state.phase !== this.state.phase && !failSafe) assertLegalTransition(this.state.phase, r.state.phase);
    assertNoConflict(r.state.desiredSignals);
    assertNoConflict(r.state.actualSignals);
    this.state = r.state;
    this.log.push(r);
    if (this.phases[this.phases.length - 1] !== r.state.phase) this.phases.push(r.state.phase);
    if (this.autoAck && r.state.pendingCommand) this.ack();
    return r;
  }

  ack(response: 'ACK' | 'NACK' | 'OFFLINE' = 'ACK') {
    const p = this.state.pendingCommand;
    if (!p) throw new Error('nothing pending');
    return this.send({ type: 'CONTROLLER_RESPONSE', commandId: p.commandId, response });
  }

  /** Advance the clock, delivering TICKs exactly when the engine asks for them. */
  advance(ms: number) {
    const end = this.now + ms;
    while (true) {
      const wake = nextWakeAt(this.state, this.cfg, this.now);
      if (wake > end) break;
      this.now = Math.max(wake, this.now);
      this.send({ type: 'TICK' });
    }
    this.now = end;
    this.send({ type: 'TICK' });
  }

  arrive(id: string, type: VehicleType, direction: Direction, seq?: number) {
    return this.send({ type: 'VEHICLE_ARRIVED', vehicleId: id, vehicleType: type, direction, sequenceNo: seq ?? ++this.seq });
  }
  clear(id: string, seq?: number) {
    return this.send({ type: 'VEHICLE_CLEARED', vehicleId: id, sequenceNo: seq ?? ++this.seq });
  }
  audits() {
    return this.log.flatMap((r) => r.audit.map((a) => a.eventType));
  }
}

describe('safety invariants', () => {
  it('rejects GREEN -> GREEN and any skipped clearance step', () => {
    expect(() => assertLegalTransition('GREEN', 'GREEN')).toThrow(SafetyViolation);
    expect(() => assertLegalTransition('GREEN', 'ALL_RED')).toThrow(SafetyViolation);
    expect(() => assertLegalTransition('YELLOW', 'GREEN')).toThrow(SafetyViolation);
    expect(() => assertLegalTransition('GREEN', 'YELLOW')).not.toThrow();
  });

  it('rejects conflicting signals (green or yellow on both axes)', () => {
    expect(() => assertNoConflict({ NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'RED' })).toThrow(SafetyViolation);
    expect(() => assertNoConflict({ NORTH: 'YELLOW', SOUTH: 'RED', EAST: 'GREEN', WEST: 'RED' })).toThrow(SafetyViolation);
  });

  it('runs the full clearance sequence with 5s yellow and 2s all-red', () => {
    const sim = new Sim();
    sim.advance(7_000); // initial recovery clearance -> NS green (tie-break)
    expect(sim.state.phase).toBe('GREEN');
    expect(sim.state.group).toBe('NS');

    sim.arrive('t1', 'TRUCK', 'EAST');
    sim.advance(10_000); // min green elapsed, EW has demand -> YELLOW
    expect(sim.state.phase).toBe('YELLOW');
    const yellowAt = sim.state.phaseStartedAt;

    sim.advance(4_900);
    expect(sim.state.phase).toBe('YELLOW');
    sim.advance(100);
    expect(sim.state.phase).toBe('ALL_RED');
    expect(sim.now - yellowAt).toBe(5_000);

    sim.advance(1_900);
    expect(sim.state.phase).toBe('ALL_RED');
    sim.advance(100);
    expect(sim.state.phase).toBe('GREEN');
    expect(sim.state.group).toBe('EW');
    expect(sim.state.desiredSignals).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'GREEN', WEST: 'GREEN' });
  });

  it('never issues a GREEN until the controller has ACKed ALL_RED', () => {
    const sim = new Sim();
    sim.autoAck = false; // boot ALL_RED was already ACKed
    sim.advance(7_000);
    expect(sim.state.phase).toBe('GREEN');
    sim.ack();
    sim.arrive('t1', 'TRUCK', 'EAST');
    sim.advance(10_000);
    sim.ack(); // yellow acked
    sim.advance(5_000); // -> ALL_RED, not acked yet
    expect(sim.state.phase).toBe('ALL_RED');
    sim.advance(2_500); // 2s all-red has elapsed, but ALL_RED is unconfirmed -> no GREEN
    expect(sim.state.phase).toBe('ALL_RED');
    expect(sim.state.desiredSignals.EAST).toBe('RED');
    sim.advance(500); // 3s ACK timeout -> fail safe
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.state.desiredSignals.EAST).toBe('RED');
  });

  it('fuzz: 2000 random events never produce a conflict or illegal transition', () => {
    const sim = new Sim();
    const dirs: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
    const types: VehicleType[] = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];
    let rnd = 42;
    const r = () => (rnd = (rnd * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const ids: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const x = r();
      if (x < 0.35) {
        const id = `v${i}`;
        ids.push(id);
        const type = r() < 0.05 ? 'EMERGENCY' : types[1 + Math.floor(r() * 3)];
        sim.arrive(id, type, dirs[Math.floor(r() * 4)]);
      } else if (x < 0.6 && ids.length) {
        sim.clear(ids.splice(Math.floor(r() * ids.length), 1)[0]);
      } else if (x < 0.65) {
        sim.send({ type: 'MANUAL_GREEN_REQUEST', direction: dirs[Math.floor(r() * 4)], operatorId: 'op' });
      } else if (x < 0.68) {
        sim.send({ type: 'RETURN_TO_AUTOMATIC', operatorId: 'op' });
      } else {
        sim.advance(Math.floor(r() * 4000));
      }
    }
    // assertions run inside Sim.send on every step
    expect(sim.log.length).toBeGreaterThan(2000);
  });
});

describe('telemetry handling', () => {
  it('ignores stale (out-of-order) sequence numbers and never goes below 0', () => {
    const sim = new Sim();
    // CLEARED (seq 2) arrives before ARRIVED (seq 1)
    expect(sim.clear('f1', 2).outcome.code).toBe('IGNORED');
    expect(sim.arrive('f1', 'FORKLIFT', 'NORTH', 1).outcome.code).toBe('STALE');
    expect(sim.state.queues.NORTH).toHaveLength(0);

    sim.arrive('f2', 'FORKLIFT', 'NORTH', 1);
    sim.clear('f2', 2);
    expect(sim.clear('f2', 3).outcome.code).toBe('IGNORED');
    expect(sim.state.queues.NORTH).toHaveLength(0);
  });

  it('ignores a second arrival for a vehicle already queued', () => {
    const sim = new Sim();
    sim.arrive('t1', 'TRUCK', 'EAST', 1);
    expect(sim.arrive('t1', 'TRUCK', 'EAST', 2).outcome.code).toBe('IGNORED');
    expect(sim.state.queues.EAST).toHaveLength(1);
  });
});

describe('emergency preemption', () => {
  it('preempts immediately (skipping min green) through YELLOW -> ALL_RED -> GREEN', () => {
    const sim = new Sim();
    sim.advance(7_000);
    expect(sim.state.group).toBe('NS');
    sim.arrive('amb', 'EMERGENCY', 'WEST');
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.state.phase).toBe('YELLOW'); // immediately, min green not yet reached
    sim.advance(7_000);
    expect(sim.state.phase).toBe('GREEN');
    expect(sim.state.group).toBe('EW');
    // holds green past max green while the emergency is present
    sim.arrive('t1', 'TRUCK', 'NORTH');
    sim.advance(60_000);
    expect(sim.state.group).toBe('EW');
    sim.clear('amb');
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('cancels manual override and rejects manual commands while active', () => {
    const sim = new Sim();
    sim.advance(7_000);
    sim.send({ type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH', operatorId: 'alice' });
    expect(sim.state.mode).toBe('MANUAL');
    sim.arrive('amb', 'EMERGENCY', 'EAST');
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.state.manual).toBeNull();
    expect(sim.audits()).toContain('MANUAL_CANCELLED');
    const r = sim.send({ type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH', operatorId: 'bob' });
    expect(r.outcome.code).toBe('REJECTED');
    sim.clear('amb');
    expect(sim.state.mode).toBe('AUTOMATIC'); // manual is not resumed
  });

  it('serves multiple emergencies first-come-first-served', () => {
    const sim = new Sim();
    sim.advance(7_000);
    sim.arrive('a1', 'EMERGENCY', 'EAST');
    sim.now += 10;
    sim.arrive('a2', 'EMERGENCY', 'NORTH');
    sim.advance(7_000);
    expect(sim.state.group).toBe('EW');
    sim.clear('a1');
    expect(sim.state.mode).toBe('EMERGENCY');
    sim.advance(7_000);
    expect(sim.state.group).toBe('NS');
  });
});

describe('manual override', () => {
  it('switches safely, latest command wins, and expires back to AUTOMATIC', () => {
    const sim = new Sim();
    sim.advance(7_000);
    sim.send({ type: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operatorId: 'alice', ttlMs: 30_000 });
    expect(sim.state.phase).toBe('YELLOW');
    sim.send({ type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH', operatorId: 'bob', ttlMs: 30_000 });
    expect(sim.audits()).toContain('MANUAL_SUPERSEDED');
    sim.advance(7_000);
    expect(sim.state.group).toBe('NS'); // bob's later request wins
    sim.advance(30_000);
    expect(sim.state.mode).toBe('AUTOMATIC');
    expect(sim.audits()).toContain('MANUAL_EXPIRED');
  });
});

describe('desired vs actual / controller faults', () => {
  it('ACK timeout enters DEGRADED with ALL_RED', () => {
    const sim = new Sim();
    sim.advance(7_000);
    sim.autoAck = false;
    sim.send({ type: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operatorId: 'op' }); // -> YELLOW, unacked
    sim.advance(3_000);
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.state.controllerStatus).toBe('TIMEOUT');
    expect(sim.state.desiredSignals).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    expect(sim.state.actualSignals.NORTH).toBe('GREEN'); // last confirmed - divergence is visible
  });

  it('NACK enters DEGRADED; a late ACK for the old command is ignored', () => {
    const sim = new Sim();
    sim.advance(7_000);
    sim.autoAck = false;
    sim.send({ type: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operatorId: 'op' });
    const yellowCmd = sim.state.pendingCommand!.commandId;
    sim.ack('NACK');
    expect(sim.state.mode).toBe('DEGRADED');
    const r = sim.send({ type: 'CONTROLLER_RESPONSE', commandId: yellowCmd, response: 'ACK' });
    expect(r.outcome.code).toBe('STALE');
  });

  it('recovers from DEGRADED only after the controller confirms ALL_RED', () => {
    const sim = new Sim();
    sim.advance(7_000);
    sim.autoAck = false;
    sim.send({ type: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operatorId: 'op' });
    sim.ack('OFFLINE');
    expect(sim.state.mode).toBe('DEGRADED');
    sim.advance(3_000); // fail-safe command times out too
    const r = sim.send({ type: 'RETURN_TO_AUTOMATIC', operatorId: 'op' });
    expect(r.outcome.code).toBe('RECOVERY_PENDING');
    expect(sim.state.mode).toBe('DEGRADED');
    sim.ack('ACK');
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('emergency during DEGRADED is logged but signals stay ALL_RED', () => {
    const sim = new Sim();
    sim.advance(7_000);
    sim.autoAck = false;
    sim.send({ type: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operatorId: 'op' });
    sim.ack('NACK');
    sim.arrive('amb', 'EMERGENCY', 'NORTH');
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.audits()).toContain('EMERGENCY_BLOCKED_FAIL_SAFE');
  });
});

describe('crash recovery', () => {
  it('a junction restored mid-GREEN goes to ALL_RED with extended clearance first', () => {
    const sim = new Sim();
    sim.advance(7_000);
    expect(sim.state.phase).toBe('GREEN');
    const persisted = JSON.parse(JSON.stringify(sim.state)); // what the DB holds
    sim.state = persisted;
    sim.send({ type: 'RECOVER' });
    expect(sim.state.phase).toBe('ALL_RED');
    sim.advance(6_900);
    expect(sim.state.phase).toBe('ALL_RED'); // 5s + 2s clearance
    sim.advance(100);
    expect(sim.state.phase).toBe('GREEN');
  });
});

describe('scheduler', () => {
  it('scores queue, priority, wait and starvation', () => {
    const s = createInitialState('j', 0);
    s.queues.EAST.push({ vehicleId: 'a', vehicleType: 'TRUCK', arrivedAt: 0 });
    s.queues.WEST.push({ vehicleId: 'b', vehicleType: 'FORKLIFT', arrivedAt: 10_000 });
    const sc = scoreGroup(s, 'EW', 20_000, DEFAULT_CONFIG);
    // 2*2 + (4+2) + 0.5*20 = 20
    expect(sc.total).toBe(20);
    const starving = scoreGroup(s, 'EW', 60_000, DEFAULT_CONFIG);
    expect(starving.starvation).toBe(1000);
  });

  it('a busy group cannot starve a single waiting vehicle forever', () => {
    const sim = new Sim();
    sim.advance(7_000); // NS green
    for (let i = 0; i < 20; i++) sim.arrive(`n${i}`, 'TRUCK', 'NORTH');
    sim.arrive('lonely', 'EMPLOYEE_VEHICLE', 'EAST');
    sim.advance(45_000 + 7_000); // max green forces a switch
    expect(sim.state.group).toBe('EW');
  });
});
