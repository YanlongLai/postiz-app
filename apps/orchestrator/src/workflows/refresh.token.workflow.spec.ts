// DappGo patch: a refresh cycle that starts with (or wakes to) an expired token
// refreshes it now instead of ending, behind patched() for running cycles.
const mockActivities = { getIntegrationsById: jest.fn(), refreshToken: jest.fn() };
let mockPatched = true;
const mockSleep = jest.fn(async (_ms: number) => {});
jest.mock('@temporalio/workflow', () => ({
  proxyActivities: () => mockActivities,
  sleep: (ms: number) => mockSleep(ms),
  patched: () => mockPatched,
}));
import { refreshTokenWorkflow } from './refresh.token.workflow';

const row = (expiresInMs: number, extra = {}) => ({
  id: 'i', deletedAt: null as Date | null, inBetweenSteps: false, refreshNeeded: false,
  tokenExpiration: new Date(Date.now() + expiresInMs), ...extra,
});

describe('refreshTokenWorkflow', () => {
  beforeEach(() => {
    mockPatched = true;
    mockSleep.mockClear();
    mockActivities.getIntegrationsById.mockReset();
    mockActivities.refreshToken.mockReset();
  });

  it('refreshes an already expired token now, then sleeps until the new expiry', async () => {
    mockActivities.getIntegrationsById
      .mockResolvedValueOnce(row(-60_000)) // loop start: expired
      .mockResolvedValueOnce(row(3_600_000)) // after the refresh
      .mockResolvedValueOnce(row(3_600_000)) // next loop: fresh, sleep
      .mockResolvedValueOnce(null); // after the sleep: deleted, cycle ends
    await expect(refreshTokenWorkflow({ organizationId: 'o', integrationId: 'i' })).resolves.toBe(false);
    expect(mockActivities.refreshToken).toHaveBeenCalledTimes(1);
    expect(mockSleep).toHaveBeenCalledTimes(1);
  });

  it('ends after one attempt when the expiry did not move or the channel got flagged', async () => {
    for (const after of [row(-1_000), row(3_600_000, { refreshNeeded: true })]) {
      mockActivities.getIntegrationsById.mockReset().mockResolvedValueOnce(row(-60_000)).mockResolvedValueOnce(after);
      mockActivities.refreshToken.mockReset();
      await expect(refreshTokenWorkflow({ organizationId: 'o', integrationId: 'i' })).resolves.toBe(false);
      expect(mockActivities.refreshToken).toHaveBeenCalledTimes(1);
    }
    expect(mockSleep).not.toHaveBeenCalled();
  });

  it('keeps the old behaviour for cycles started before the patch (replay)', async () => {
    mockPatched = false;
    mockActivities.getIntegrationsById.mockResolvedValueOnce(row(-60_000));
    await expect(refreshTokenWorkflow({ organizationId: 'o', integrationId: 'i' })).resolves.toBe(false);
    expect(mockActivities.refreshToken).not.toHaveBeenCalled();
  });
});
