import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Subject } from 'rxjs';
import { DataSource } from 'typeorm';
import { ControllerSimulatorService } from '../controller/controller-simulator.service';
import { DEFAULT_CONFIG, activeEmergency, createInitialState, nextWakeAt, step } from '../domain/engine';
import { scoreAll } from '../domain/scheduler';
import { DIRECTIONS, EngineInput, JunctionConfig, JunctionState, SafetyViolation, StepOutcome } from '../domain/types';
import { AuditLogEntity, JunctionEntity } from '../persistence/entities';
import { Mailbox } from './mailbox';

interface Actor {
  id: string;
  name: string;
  config: JunctionConfig;
  state: JunctionState;
  version: number;
  mailbox: Mailbox;
  timer: NodeJS.Timeout | null;
}

export interface TelemetryRecord {
  eventId: string;
  eventType: string;
  vehicleId: string;
  vehicleType: string;
  direction: string | null;
  sequenceNo: number;
  timestamp: Date;
}

export interface DispatchResult {
  outcome: StepOutcome | { code: 'DUPLICATE'; message: string };
  junction: ReturnType<JunctionRuntimeService['toView']>;
}

/**
 * Glue between the pure domain engine and the outside world.
 *
 *  1. serialise every message per junction (Mailbox)
 *  2. run the pure engine
 *  3. persist snapshot + audit (+ telemetry dedupe row) in ONE transaction,
 *     guarded by an optimistic version check
 *  4. only after commit: send controller commands, reschedule timers, notify UI
 *
 * If the transaction fails, the in-memory state is left untouched, so memory and
 * database never disagree.
 */
@Injectable()
export class JunctionRuntimeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('JunctionRuntime');
  private readonly actors = new Map<string, Actor>();
  readonly updates$ = new Subject<string>();

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly controller: ControllerSimulatorService,
  ) {}

  async onApplicationBootstrap() {
    await this.ensureAuditLogImmutable();
    this.controller.onResponse((junctionId, commandId, response) => {
      this.dispatch(junctionId, { type: 'CONTROLLER_RESPONSE', commandId, response }).catch((e) =>
        this.logger.error(`controller response failed: ${e.message}`),
      );
    });

    const rows = await this.ds.getRepository(JunctionEntity).find({ order: { createdAt: 'ASC' } });
    if (rows.length === 0 && process.env.SEED_DEFAULT_JUNCTION !== 'false') {
      await this.createJunction('junction-a', 'Junction A', {});
      return;
    }
    for (const row of rows) {
      this.register(row);
      // Crash recovery: every junction re-enters through the RECOVER path.
      await this.dispatch(row.id, { type: 'RECOVER' });
      this.logger.log(`Recovered ${row.id} (was ${row.state.mode}/${row.state.phase})`);
    }
  }

  onModuleDestroy() {
    for (const a of this.actors.values()) if (a.timer) clearTimeout(a.timer);
  }

  // ------------------------------------------------------------------ junctions

  async createJunction(id: string, name: string, overrides: Partial<JunctionConfig>) {
    if (this.actors.has(id)) throw new ConflictException(`Junction ${id} already exists`);
    // yellow / all-red are fixed by the safety spec and cannot be overridden.
    const config: JunctionConfig = { ...DEFAULT_CONFIG, ...overrides, yellowMs: DEFAULT_CONFIG.yellowMs, allRedMs: DEFAULT_CONFIG.allRedMs };
    if (config.minGreenMs > config.maxGreenMs) throw new ConflictException('min_green must be <= max_green');
    const row = this.ds.getRepository(JunctionEntity).create({
      id,
      name,
      config,
      state: createInitialState(id, Date.now()),
      version: 0,
    });
    try {
      await this.ds.getRepository(JunctionEntity).insert(row);
    } catch (e: any) {
      if (e?.code === '23505') throw new ConflictException(`Junction ${id} already exists`);
      throw e;
    }
    this.register(row);
    await this.dispatch(id, { type: 'RECOVER' });
    return this.view(id);
  }

  list() {
    return [...this.actors.values()].map((a) => ({
      id: a.id,
      name: a.name,
      mode: a.state.mode,
      phase: a.state.phase,
      group: a.state.group,
      controller_status: a.state.controllerStatus,
    }));
  }

  view(id: string) {
    return this.toView(this.actor(id));
  }

  has(id: string) {
    return this.actors.has(id);
  }

  // ------------------------------------------------------------------ dispatch

  dispatch(junctionId: string, input: EngineInput, telemetry?: TelemetryRecord): Promise<DispatchResult> {
    const actor = this.actor(junctionId);
    return actor.mailbox.run(() => this.process(actor, input, telemetry));
  }

  private async process(actor: Actor, input: EngineInput, telemetry?: TelemetryRecord): Promise<DispatchResult> {
    const now = Date.now();
    let result;
    try {
      result = step(actor.state, input, now, actor.config);
    } catch (e) {
      if (e instanceof SafetyViolation) {
        this.logger.error(`${actor.id}: ${e.message} (input ${input.type}) - state unchanged`);
        throw new InternalServerErrorException(e.message);
      }
      throw e;
    }

    const changed = result.audit.length > 0 || JSON.stringify(result.state) !== JSON.stringify(actor.state);
    let duplicate = false;

    if (changed || telemetry) {
      await this.ds.transaction(async (m) => {
        if (telemetry) {
          const inserted: unknown[] = await m.query(
            `INSERT INTO telemetry_events
               (event_id, junction_id, event_type, vehicle_id, vehicle_type, direction, sequence_no, event_timestamp, outcome)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (event_id) DO NOTHING
             RETURNING event_id`,
            [
              telemetry.eventId,
              actor.id,
              telemetry.eventType,
              telemetry.vehicleId,
              telemetry.vehicleType,
              telemetry.direction,
              telemetry.sequenceNo,
              telemetry.timestamp,
              result.outcome.code,
            ],
          );
          if (inserted.length === 0) {
            duplicate = true;
            return; // idempotent: same event_id already processed, change nothing
          }
        }
        if (!changed) return;

        const upd = await m
          .createQueryBuilder()
          .update(JunctionEntity)
          .set({ state: result.state, version: () => 'version + 1' })
          .where('id = :id AND version = :v', { id: actor.id, v: actor.version })
          .execute();
        if (upd.affected !== 1) {
          // Another process wrote this junction: refuse rather than overwrite.
          throw new ConflictException(`Concurrent modification of ${actor.id} (version ${actor.version})`);
        }
        if (result.audit.length) {
          const at = new Date(now);
          await m.insert(
            AuditLogEntity,
            result.audit.map((a) => ({
              junctionId: actor.id,
              createdAt: at,
              eventType: a.eventType,
              mode: result.state.mode,
              phase: result.state.phase,
              direction: a.direction ?? null,
              message: a.message,
              details: (a.details ?? null) as any,
              desiredSignals: result.state.desiredSignals,
              actualSignals: result.state.actualSignals,
            })),
          );
        }
      });
    }

    if (duplicate) {
      return { outcome: { code: 'DUPLICATE', message: `event ${telemetry!.eventId} already processed` }, junction: this.toView(actor) };
    }

    if (changed) {
      actor.state = result.state;
      actor.version += 1;
      // Side effects only after the commit succeeded.
      for (const cmd of result.commands) this.controller.send(cmd);
      this.updates$.next(actor.id);
    }
    this.schedule(actor);
    return { outcome: result.outcome, junction: this.toView(actor) };
  }

  /** Non-blocking timers: one setTimeout per junction, re-armed after every message. */
  private schedule(actor: Actor) {
    if (actor.timer) clearTimeout(actor.timer);
    const delay = Math.max(0, nextWakeAt(actor.state, actor.config, Date.now()) - Date.now());
    actor.timer = setTimeout(() => {
      actor.timer = null;
      this.dispatch(actor.id, { type: 'TICK' }).catch((e) => this.logger.error(`tick ${actor.id}: ${e.message}`));
    }, delay);
  }

  // ------------------------------------------------------------------ helpers

  private register(row: JunctionEntity) {
    this.actors.set(row.id, {
      id: row.id,
      name: row.name,
      config: row.config,
      state: row.state,
      version: row.version,
      mailbox: new Mailbox(),
      timer: null,
    });
  }

  private actor(id: string): Actor {
    const a = this.actors.get(id);
    if (!a) throw new NotFoundException(`Junction ${id} not found`);
    return a;
  }

  toView(a: Actor) {
    const s = a.state;
    const now = Date.now();
    const em = activeEmergency(s);
    const scores = scoreAll(s, now, a.config);
    return {
      id: a.id,
      name: a.name,
      version: a.version,
      server_time: new Date(now).toISOString(),
      mode: s.mode,
      phase: s.phase,
      active_group: s.group,
      phase_started_at: new Date(s.phaseStartedAt).toISOString(),
      phase_min_ends_at: new Date(s.phaseMinEndsAt).toISOString(),
      desired_signals: s.desiredSignals,
      actual_signals: s.actualSignals,
      in_sync: DIRECTIONS.every((d) => s.desiredSignals[d] === s.actualSignals[d]),
      controller_status: s.controllerStatus,
      pending_command: s.pendingCommand
        ? {
            command_id: s.pendingCommand.commandId,
            signals: s.pendingCommand.signals,
            sent_at: new Date(s.pendingCommand.sentAt).toISOString(),
            deadline: new Date(s.pendingCommand.deadline).toISOString(),
          }
        : null,
      queues: Object.fromEntries(
        DIRECTIONS.map((d) => [
          d,
          {
            count: s.queues[d].length,
            vehicles: s.queues[d].map((v) => ({
              vehicle_id: v.vehicleId,
              vehicle_type: v.vehicleType,
              waiting_seconds: Math.round((now - v.arrivedAt) / 1000),
            })),
          },
        ]),
      ),
      scores,
      manual: s.manual
        ? { direction: s.manual.direction, group: s.manual.group, operator_id: s.manual.operatorId, expires_at: new Date(s.manual.expiresAt).toISOString() }
        : null,
      active_emergency: em ? { vehicle_id: em.vehicleId, direction: em.direction } : null,
      degraded_reason: s.degradedReason,
      recovery_requested: s.recoveryRequested,
      config: a.config,
      mailbox_depth: a.mailbox.pending,
    };
  }

  /** The audit log is immutable at the database level, not just by convention. */
  private async ensureAuditLogImmutable() {
    await this.ds.query(`
      CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'audit_log is append-only'; END;
      $$ LANGUAGE plpgsql;
    `);
    await this.ds.query(`DROP TRIGGER IF EXISTS audit_log_no_update ON audit_log`);
    await this.ds.query(`
      CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
      FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
    `);
  }
}
