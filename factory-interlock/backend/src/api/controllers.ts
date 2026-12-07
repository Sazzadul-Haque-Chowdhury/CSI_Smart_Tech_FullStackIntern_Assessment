import { Body, Controller, Get, HttpCode, HttpException, MessageEvent, NotFoundException, Param, Post, Query, Sse } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { Observable, filter, interval, map, merge, of } from 'rxjs';
import { DataSource } from 'typeorm';
import { ControllerSimulatorService } from '../controller/controller-simulator.service';
import { AuditLogEntity } from '../persistence/entities';
import { JunctionRuntimeService } from '../runtime/junction-runtime.service';
import { ControllerAckDto, ControllerSimulationDto, CreateJunctionDto, HistoryQueryDto, JunctionCommandDto, TelemetryEventDto } from './dto';

const summary = (j: any) => ({
  id: j.id,
  mode: j.mode,
  phase: j.phase,
  active_group: j.active_group,
  queues: Object.fromEntries(Object.entries(j.queues).map(([d, q]: [string, any]) => [d, q.count])),
});

@ApiTags('telemetry')
@Controller('telemetry')
export class TelemetryController {
  constructor(private readonly runtime: JunctionRuntimeService) {}

  @Post('events')
  @HttpCode(202)
  @ApiOperation({ summary: 'Ingest VEHICLE_ARRIVED / VEHICLE_CLEARED (idempotent by event_id)' })
  async ingest(@Body() dto: TelemetryEventDto) {
    const res = await this.runtime.dispatch(
      dto.junction_id,
      dto.event_type === 'VEHICLE_ARRIVED'
        ? { type: 'VEHICLE_ARRIVED', vehicleId: dto.vehicle_id, vehicleType: dto.vehicle_type, direction: dto.direction!, sequenceNo: dto.sequence_no }
        : { type: 'VEHICLE_CLEARED', vehicleId: dto.vehicle_id, vehicleType: dto.vehicle_type, direction: dto.direction, sequenceNo: dto.sequence_no },
      {
        eventId: dto.event_id,
        eventType: dto.event_type,
        vehicleId: dto.vehicle_id,
        vehicleType: dto.vehicle_type,
        direction: dto.direction ?? null,
        sequenceNo: dto.sequence_no,
        timestamp: new Date(dto.timestamp),
      },
    );
    return { event_id: dto.event_id, status: res.outcome.code, message: res.outcome.message, junction: summary(res.junction) };
  }
}

@ApiTags('junctions')
@Controller('junctions')
export class JunctionsController {
  constructor(
    private readonly runtime: JunctionRuntimeService,
    @InjectDataSource() private readonly ds: DataSource,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List junctions' })
  list() {
    return this.runtime.list();
  }

  @Post()
  @ApiOperation({ summary: 'Create / configure a new junction at runtime' })
  create(@Body() dto: CreateJunctionDto) {
    const s = (v?: number) => (v === undefined ? undefined : v * 1000);
    const overrides = Object.fromEntries(
      Object.entries({
        minGreenMs: s(dto.min_green_seconds),
        maxGreenMs: s(dto.max_green_seconds),
        ackTimeoutMs: s(dto.ack_timeout_seconds),
        manualTtlMs: s(dto.manual_ttl_seconds),
        starvationMs: s(dto.starvation_seconds),
      }).filter(([, v]) => v !== undefined),
    );
    return this.runtime.createJunction(dto.id, dto.name, overrides);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Live junction state: desired vs actual signals, queues, mode, scores' })
  get(@Param('id') id: string) {
    return this.runtime.view(id);
  }

  @Sse(':id/stream')
  @ApiOperation({ summary: 'Server-sent events: junction view on every change (and every second)' })
  stream(@Param('id') id: string): Observable<MessageEvent> {
    if (!this.runtime.has(id)) throw new NotFoundException(`Junction ${id} not found`);
    return merge(of(id), this.runtime.updates$.pipe(filter((j) => j === id)), interval(1000)).pipe(
      map(() => ({ data: this.runtime.view(id) })),
    );
  }

  @Post(':id/commands')
  @HttpCode(202)
  @ApiOperation({ summary: 'Operator intent: MANUAL_GREEN_REQUEST or RETURN_TO_AUTOMATIC' })
  async command(@Param('id') id: string, @Body() dto: JunctionCommandDto) {
    const res = await this.runtime.dispatch(
      id,
      dto.type === 'MANUAL_GREEN_REQUEST'
        ? { type: 'MANUAL_GREEN_REQUEST', direction: dto.direction!, operatorId: dto.operator_id, ttlMs: dto.ttl_seconds ? dto.ttl_seconds * 1000 : undefined }
        : { type: 'RETURN_TO_AUTOMATIC', operatorId: dto.operator_id },
    );
    if (res.outcome.code === 'REJECTED') {
      throw new HttpException({ statusCode: 409, status: 'REJECTED', message: res.outcome.message }, 409);
    }
    return { status: res.outcome.code, message: res.outcome.message, junction: summary(res.junction) };
  }

  @Get(':id/history')
  @ApiOperation({ summary: 'Immutable audit log, filterable by event_type, direction, mode and time range' })
  async history(@Param('id') id: string, @Query() q: HistoryQueryDto) {
    if (!this.runtime.has(id)) throw new NotFoundException(`Junction ${id} not found`);
    const qb = this.ds.getRepository(AuditLogEntity).createQueryBuilder('a').where('a.junction_id = :id', { id });
    if (q.event_type) qb.andWhere('a.event_type IN (:...types)', { types: q.event_type.split(',').map((t) => t.trim()) });
    if (q.direction) qb.andWhere('a.direction = :dir', { dir: q.direction });
    if (q.mode) qb.andWhere('a.mode = :mode', { mode: q.mode });
    if (q.from) qb.andWhere('a.created_at >= :from', { from: q.from });
    if (q.to) qb.andWhere('a.created_at <= :to', { to: q.to });
    const [rows, total] = await qb
      .orderBy('a.id', 'DESC')
      .take(q.limit ?? 100)
      .skip(q.offset ?? 0)
      .getManyAndCount();
    return {
      total,
      items: rows.map((r) => ({
        id: Number(r.id),
        at: r.createdAt,
        event_type: r.eventType,
        mode: r.mode,
        phase: r.phase,
        direction: r.direction,
        message: r.message,
        details: r.details,
        desired_signals: r.desiredSignals,
        actual_signals: r.actualSignals,
      })),
    };
  }
}

@ApiTags('controller')
@Controller('controller')
export class ControllerSimController {
  constructor(
    private readonly sim: ControllerSimulatorService,
    private readonly runtime: JunctionRuntimeService,
  ) {}

  @Post('ack')
  @HttpCode(202)
  @ApiOperation({ summary: 'Simulate a controller response (ACK, NACK, OFFLINE, or delayed ACK via delay_ms)' })
  ack(@Body() dto: ControllerAckDto) {
    if (!this.runtime.has(dto.junction_id)) throw new NotFoundException(`Junction ${dto.junction_id} not found`);
    const r = this.sim.respond(dto.junction_id, dto.response, dto.command_id, dto.delay_ms ?? 0);
    if (!r) throw new HttpException({ statusCode: 409, message: 'No command has been sent to this junction yet' }, 409);
    return { scheduled: true, response: dto.response, command_id: r.commandId, deliver_at: r.deliverAt };
  }

  @Post('simulation')
  @ApiOperation({ summary: 'Set simulated controller behaviour: AUTO_ACK, MANUAL, NACK, OFFLINE' })
  simulation(@Body() dto: ControllerSimulationDto) {
    if (!this.runtime.has(dto.junction_id)) throw new NotFoundException(`Junction ${dto.junction_id} not found`);
    return this.sim.setBehavior(dto.junction_id, dto.behavior, dto.ack_delay_ms);
  }

  @Get(':junctionId')
  @ApiOperation({ summary: 'Simulated controller status' })
  status(@Param('junctionId') id: string) {
    if (!this.runtime.has(id)) throw new NotFoundException(`Junction ${id} not found`);
    return this.sim.status(id);
  }
}
