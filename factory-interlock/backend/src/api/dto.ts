import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { DIRECTIONS, MODES, VEHICLE_TYPES } from '../domain/types';
import { SIM_BEHAVIORS } from '../controller/controller-simulator.service';

const JUNCTION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export class TelemetryEventDto {
  @ApiProperty({ example: '3f2b8c1e-evt-0001' })
  @IsString() @IsNotEmpty() @MaxLength(128)
  event_id: string;

  @ApiProperty({ example: 'junction-a' })
  @Matches(JUNCTION_ID)
  junction_id: string;

  @ApiProperty({ enum: ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'] })
  @IsIn(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'])
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';

  @ApiProperty({ example: 'TRUCK-17' })
  @IsString() @IsNotEmpty() @MaxLength(128)
  vehicle_id: string;

  @ApiProperty({ enum: VEHICLE_TYPES })
  @IsIn(VEHICLE_TYPES as unknown as string[])
  vehicle_type: (typeof VEHICLE_TYPES)[number];

  @ApiPropertyOptional({ enum: DIRECTIONS, description: 'Required for VEHICLE_ARRIVED; optional for VEHICLE_CLEARED' })
  @ValidateIf((o) => o.event_type === 'VEHICLE_ARRIVED' || o.direction !== undefined)
  @IsIn(DIRECTIONS as unknown as string[])
  direction?: (typeof DIRECTIONS)[number];

  @ApiProperty({ example: 1, description: 'Monotonic per vehicle_id' })
  @IsInt() @Min(0)
  sequence_no: number;

  @ApiProperty({ example: '2026-12-07T10:00:00.000Z' })
  @IsISO8601({ strict: true })
  timestamp: string;
}

export class JunctionCommandDto {
  @ApiProperty({ enum: ['MANUAL_GREEN_REQUEST', 'RETURN_TO_AUTOMATIC'] })
  @IsIn(['MANUAL_GREEN_REQUEST', 'RETURN_TO_AUTOMATIC'])
  type: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC';

  @ApiPropertyOptional({ enum: DIRECTIONS, description: 'Required for MANUAL_GREEN_REQUEST' })
  @ValidateIf((o) => o.type === 'MANUAL_GREEN_REQUEST')
  @IsIn(DIRECTIONS as unknown as string[])
  direction?: (typeof DIRECTIONS)[number];

  @ApiProperty({ example: 'operator-1' })
  @IsString() @IsNotEmpty() @MaxLength(64)
  operator_id: string;

  @ApiPropertyOptional({ example: 120, description: 'Manual override lifetime (10-3600s)' })
  @IsOptional() @IsInt() @Min(10) @Max(3600)
  ttl_seconds?: number;
}

export class CreateJunctionDto {
  @ApiProperty({ example: 'junction-b' })
  @Matches(JUNCTION_ID, { message: 'id must be lowercase letters, digits and dashes' })
  id: string;

  @ApiProperty({ example: 'Junction B' })
  @IsString() @IsNotEmpty() @MaxLength(120)
  name: string;

  @ApiPropertyOptional({ example: 10 }) @IsOptional() @IsInt() @Min(5) @Max(120)
  min_green_seconds?: number;

  @ApiPropertyOptional({ example: 45 }) @IsOptional() @IsInt() @Min(10) @Max(300)
  max_green_seconds?: number;

  @ApiPropertyOptional({ example: 3 }) @IsOptional() @IsInt() @Min(1) @Max(30)
  ack_timeout_seconds?: number;

  @ApiPropertyOptional({ example: 120 }) @IsOptional() @IsInt() @Min(10) @Max(3600)
  manual_ttl_seconds?: number;

  @ApiPropertyOptional({ example: 60 }) @IsOptional() @IsInt() @Min(10) @Max(600)
  starvation_seconds?: number;
}

export class HistoryQueryDto {
  @ApiPropertyOptional({ description: 'Comma-separated event types, e.g. PHASE_CHANGE,FAIL_SAFE_ENGAGED' })
  @IsOptional() @IsString()
  event_type?: string;

  @ApiPropertyOptional({ enum: DIRECTIONS })
  @IsOptional() @IsIn(DIRECTIONS as unknown as string[])
  direction?: string;

  @ApiPropertyOptional({ enum: MODES })
  @IsOptional() @IsIn(MODES as unknown as string[])
  mode?: string;

  @ApiPropertyOptional() @IsOptional() @IsISO8601()
  from?: string;

  @ApiPropertyOptional() @IsOptional() @IsISO8601()
  to?: string;

  @ApiPropertyOptional({ default: 100 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500)
  limit?: number;

  @ApiPropertyOptional({ default: 0 }) @IsOptional() @Type(() => Number) @IsInt() @Min(0)
  offset?: number;
}

export class ControllerAckDto {
  @ApiProperty({ example: 'junction-a' })
  @Matches(JUNCTION_ID)
  junction_id: string;

  @ApiProperty({ enum: ['ACK', 'NACK', 'OFFLINE'] })
  @IsIn(['ACK', 'NACK', 'OFFLINE'])
  response: 'ACK' | 'NACK' | 'OFFLINE';

  @ApiPropertyOptional({ description: 'Defaults to the latest command sent to this junction' })
  @IsOptional() @IsString()
  command_id?: string;

  @ApiPropertyOptional({ example: 0, description: 'Delay before delivery. > ack timeout simulates a late ACK' })
  @IsOptional() @IsInt() @Min(0) @Max(60000)
  delay_ms?: number;
}

export class ControllerSimulationDto {
  @ApiProperty({ example: 'junction-a' })
  @Matches(JUNCTION_ID)
  junction_id: string;

  @ApiProperty({ enum: SIM_BEHAVIORS })
  @IsIn(SIM_BEHAVIORS as unknown as string[])
  behavior: (typeof SIM_BEHAVIORS)[number];

  @ApiPropertyOptional({ example: 300 })
  @IsOptional() @IsInt() @Min(0) @Max(60000)
  ack_delay_ms?: number;
}
