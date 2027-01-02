import { INestApplicationContext } from '@nestjs/common';
import { TemporalWorkerManagerService } from 'nestjs-temporal-core';
import { announceStop } from '@gitroom/orchestrator/stopping';

// DappGo: an update replaces the Pod while posts are being published. The
// worker stops taking work at once (the new Pod takes it) and finishes the
// activities it is running; only then the database is closed and the process
// ends. ecosystem.config.cjs and the Pod's grace period wait longer than this.
const DEFAULT_SECONDS = 200;

type Worker = { getState(): string; shutdown(): void };

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function temporalWorkers(app: INestApplicationContext): Worker[] {
  // the library keeps its workers private and its own shutdown does not wait
  const manager = app.get(TemporalWorkerManagerService, {
    strict: false,
  }) as unknown as { workers: Map<string, { worker?: Worker | null }> };
  return [...manager.workers.values()]
    .map((instance) => instance.worker)
    .filter((worker): worker is Worker => !!worker);
}

export async function drain(
  workers: Worker[],
  seconds = Number(process.env.POSTIZ_DRAIN_SECONDS) || DEFAULT_SECONDS
): Promise<boolean> {
  for (const worker of workers) {
    try {
      worker.shutdown();
    } catch (err) {
      /**not running, or already stopping**/
    }
  }
  const open = () =>
    workers.filter((worker) =>
      ['STOPPING', 'DRAINING', 'DRAINED'].includes(worker.getState())
    ).length;
  const end = Date.now() + seconds * 1000;
  while (open() && Date.now() < end) await pause(250);
  return !open();
}

export function drainOnStop(
  app: INestApplicationContext,
  exit: (code: number) => void = (code) => process.exit(code)
) {
  let stopping = false;
  const stop = async (signal: string) => {
    // dotenv and PM2 both pass the signal on
    if (stopping) return;
    stopping = true;
    announceStop();
    const started = Date.now();
    console.log(`Orchestrator: ${signal}, finishing the running activities`);
    let done = false;
    try {
      done = await drain(temporalWorkers(app));
      await Promise.race([app.close(), pause(5000)]);
    } catch (err) {
      console.error('Orchestrator: stopping failed', err);
    }
    console.log(
      `Orchestrator: ${done ? 'finished' : 'NOT finished'} after ${Math.round(
        (Date.now() - started) / 1000
      )} s`
    );
    exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => void stop(signal));
  }
}
