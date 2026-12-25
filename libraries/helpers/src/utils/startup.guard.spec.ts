import { startOrExit } from './startup.guard';

describe('startOrExit', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    delete process.env.POSTIZ_STARTUP_TIMEOUT_SECONDS;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('leaves a started service running', async () => {
    const exit = jest.fn();
    await startOrExit('backend', async () => {}, exit);
    jest.advanceTimersByTime(3600_000);
    expect(exit).not.toHaveBeenCalled();
  });

  it('exits when the start fails', async () => {
    const exit = jest.fn();
    await startOrExit(
      'backend',
      async () => {
        throw new Error('no database');
      },
      exit
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits when the start hangs', () => {
    const exit = jest.fn();
    startOrExit('backend', () => new Promise(() => {}), exit);
    jest.advanceTimersByTime(299_000);
    expect(exit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('can switch the time limit off', () => {
    process.env.POSTIZ_STARTUP_TIMEOUT_SECONDS = '0';
    const exit = jest.fn();
    startOrExit('backend', () => new Promise(() => {}), exit);
    jest.advanceTimersByTime(3600_000);
    expect(exit).not.toHaveBeenCalled();
  });
});
