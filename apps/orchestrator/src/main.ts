import './network.defaults';
import { initializeSentry } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';
initializeSentry('orchestrator', true);
import 'source-map-support/register';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
dayjs.extend(utc);

import { NestFactory } from '@nestjs/core';
import { AppModule } from '@gitroom/orchestrator/app.module';
import { drainOnStop } from '@gitroom/orchestrator/drain';
import { startOrExit } from '@gitroom/helpers/utils/startup.guard';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // instead of Nest's shutdown hooks: they close the database and end the
  // process at once, in the middle of a publish
  drainOnStop(app);
  const port = process.env.ORCHESTRATOR_PORT || 3002;
  await app.listen(port);
  console.log(`Orchestrator health check listening on port ${port}`);
}

startOrExit('Orchestrator', bootstrap);
