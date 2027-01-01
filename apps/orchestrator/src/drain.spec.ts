import { drain, temporalWorkers } from './drain';

const worker = (state: string, stopsAfterMs = 0) => {
  const self = {
    state,
    getState: () => self.state,
    shutdown: jest.fn(() => {
      if (self.state !== 'RUNNING') throw new Error(`is ${self.state}`);
      self.state = 'STOPPING';
      setTimeout(() => (self.state = 'STOPPED'), stopsAfterMs);
    }),
  };
  return self;
};

describe('drain', () => {
  it('waits until every worker finished its activities', async () => {
    const quick = worker('RUNNING');
    const busy = worker('RUNNING', 700);
    const started = Date.now();
    await expect(drain([quick, busy], 5)).resolves.toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(700);
    expect(busy.shutdown).toHaveBeenCalledTimes(1);
  });

  it('gives up at the limit', async () => {
    await expect(drain([worker('RUNNING', 5000)], 0.3)).resolves.toBe(false);
  });

  it('also waits for a worker that is already stopping, not for a failed one', async () => {
    const stopping = worker('STOPPING');
    setTimeout(() => (stopping.state = 'STOPPED'), 400);
    await expect(drain([stopping, worker('FAILED')], 5)).resolves.toBe(true);
  });

  it('reads the workers of nestjs-temporal-core', () => {
    const one = worker('RUNNING');
    const app = {
      get: () => ({ workers: new Map([['main', { worker: one }], ['x', { worker: null }]]) }),
    };
    expect(temporalWorkers(app as any)).toEqual([one]);
  });
});
