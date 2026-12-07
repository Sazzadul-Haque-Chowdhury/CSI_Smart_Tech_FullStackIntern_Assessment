import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { JunctionConfig, JunctionState } from '../domain/types';

/**
 * One row per junction. The whole aggregate (mode, phase, queues, pending command,
 * manual override...) is stored as a JSONB snapshot, updated atomically together
 * with its audit rows. `version` is an optimistic lock.
 */
@Entity('junctions')
export class JunctionEntity {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id: string;

  @Column({ type: 'varchar', length: 120 })
  name: string;

  @Column({ type: 'jsonb' })
  config: JunctionConfig;

  @Column({ type: 'jsonb' })
  state: JunctionState;

  @Column({ type: 'int', default: 0 })
  version: number;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt: Date;
}

/** Append-only. UPDATE/DELETE are blocked by a database trigger (see DatabaseBootstrap). */
@Entity('audit_log')
@Index(['junctionId', 'id'])
export class AuditLogEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id: string;

  @Column({ name: 'junction_id', type: 'varchar', length: 64 })
  junctionId: string;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Index()
  @Column({ name: 'event_type', type: 'varchar', length: 64 })
  eventType: string;

  @Column({ type: 'varchar', length: 16 })
  mode: string;

  @Column({ type: 'varchar', length: 16 })
  phase: string;

  @Column({ type: 'varchar', length: 8, nullable: true })
  direction: string | null;

  @Column({ type: 'text' })
  message: string;

  @Column({ type: 'jsonb', nullable: true })
  details: any;

  @Column({ name: 'desired_signals', type: 'jsonb' })
  desiredSignals: Record<string, string>;

  @Column({ name: 'actual_signals', type: 'jsonb' })
  actualSignals: Record<string, string>;
}

/** Raw telemetry, keyed by event_id: the primary key *is* the idempotency guarantee. */
@Entity('telemetry_events')
export class TelemetryEventEntity {
  @PrimaryColumn({ name: 'event_id', type: 'varchar', length: 128 })
  eventId: string;

  @Column({ name: 'junction_id', type: 'varchar', length: 64 })
  junctionId: string;

  @Column({ name: 'event_type', type: 'varchar', length: 32 })
  eventType: string;

  @Column({ name: 'vehicle_id', type: 'varchar', length: 128 })
  vehicleId: string;

  @Column({ name: 'vehicle_type', type: 'varchar', length: 32 })
  vehicleType: string;

  @Column({ type: 'varchar', length: 8, nullable: true })
  direction: string | null;

  @Column({ name: 'sequence_no', type: 'bigint' })
  sequenceNo: string;

  @Column({ name: 'event_timestamp', type: 'timestamptz' })
  eventTimestamp: Date;

  @CreateDateColumn({ name: 'received_at', type: 'timestamptz' })
  receivedAt: Date;

  /** APPLIED | STALE | IGNORED */
  @Column({ type: 'varchar', length: 16 })
  outcome: string;
}
