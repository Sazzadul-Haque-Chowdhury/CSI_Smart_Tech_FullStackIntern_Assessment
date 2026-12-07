import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ControllerSimController, JunctionsController, TelemetryController } from './api/controllers';
import { ControllerSimulatorService } from './controller/controller-simulator.service';
import { AuditLogEntity, JunctionEntity, TelemetryEventEntity } from './persistence/entities';
import { JunctionRuntimeService } from './runtime/junction-runtime.service';

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      url: process.env.DATABASE_URL ?? 'postgres://interlock:interlock@localhost:5432/interlock',
      entities: [JunctionEntity, AuditLogEntity, TelemetryEventEntity],
      // Fine for an assessment; a production build would use migrations.
      synchronize: true,
    }),
  ],
  controllers: [TelemetryController, JunctionsController, ControllerSimController],
  providers: [ControllerSimulatorService, JunctionRuntimeService],
})
export class AppModule {}
