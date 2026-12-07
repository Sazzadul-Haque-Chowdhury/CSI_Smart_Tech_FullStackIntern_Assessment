import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { writeFileSync } from 'fs';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.setGlobalPrefix('api');
  app.enableCors();
  app.enableShutdownHooks();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true, // malformed / unknown fields -> 400
      transform: true,
    }),
  );

  const doc = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Factory Traffic & Bay Interlock API')
      .setDescription('Event-driven junction interlock: telemetry, operator intents, controller simulation, audit log')
      .setVersion('1.0')
      .build(),
  );
  SwaggerModule.setup('api/docs', app, doc);
  if (process.env.WRITE_OPENAPI) writeFileSync(process.env.WRITE_OPENAPI, JSON.stringify(doc, null, 2));

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(`API on http://localhost:${port}/api  |  Swagger on http://localhost:${port}/api/docs`);
}
bootstrap();
