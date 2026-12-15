// DappGo patch 'refresh-cycle-v2': the refresh cycle uses its own activity
// (boolean result, passing errors retried), refreshes an already expired token
// now, and continues as new every 24 passes. Without the patch (replay of an
// older history) it behaves exactly as before.
const mockActivities = {
  getIntegrationsById: jest.fn(),
  refreshToken: jest.fn(),
  refreshTokenForCycle: jest.fn(),
};
let mockPatched = true;
let mockSuggested = false;
const mockSleep = jest.fn(async (_ms: number) => {});
const mockContinueAsNew = jest.fn(async (args: unknown) => ({ continuedAsNew: args }));
jest.mock('@temporalio/workflow', () => ({
  proxyActivities: () => mockActivities,
  sleep: (ms: number) => mockSleep(ms),
  patched: () => mockPatched,
  workflowInfo: () => ({ continueAsNewSuggested: mockSuggested }),
  continueAsNew: (args: unknown) => mockContinueAsNew(args),
}));
import { refreshTokenWorkflow } from './refresh.token.workflow';

const row = (expiresInMs: number, extra = {}) => ({
  id: 'i', deletedAt: null as Date | null, inBetweenSteps: false, refreshNeeded: false,
  tokenExpiration: new Date(Date.now() + expiresInMs), ...extra,
});
const args = { organizationId: 'o', integrationId: 'i' };

describe('refreshTokenWorkflow', () => {
  beforeEach(() => {
    mockPatched = true;
    mockSuggested = false;
    mockSleep.mockClear();
    mockContinueAsNew.mockClear();
    for (const fn of Object.values(mockActivities)) fn.mockReset();
  });

  it('refreshes an already expired token now through the cycle activity, then sleeps until the new expiry', async () => {
    mockActivities.getIntegrationsById
      .mockResolvedValueOnce(row(-60_000)) // loop start: expired
      .mockResolvedValueOnce(row(3_600_000)) // after the refresh
      .mockResolvedValueOnce(row(3_600_000)) // next loop: fresh, sleep
      .mockResolvedValueOnce(null); // after the sleep: deleted, cycle ends
    await expect(refreshTokenWorkflow(args)).resolves.toBe(false);
    expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(1);
    expect(mockActivities.refreshToken).not.toHaveBeenCalled();
    expect(mockSleep).toHaveBeenCalledTimes(1);
  });

  it('ends after one attempt when the expiry did not move or the channel got flagged', async () => {
    for (const after of [row(-1_000), row(3_600_000, { refreshNeeded: true })]) {
      mockActivities.getIntegrationsById.mockReset().mockResolvedValueOnce(row(-60_000)).mockResolvedValueOnce(after);
      mockActivities.refreshTokenForCycle.mockReset();
      await expect(refreshTokenWorkflow(args)).resolves.toBe(false);
      expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(1);
    }
    expect(mockSleep).not.toHaveBeenCalled();
  });

  it('continues as new after 24 passes, or when Temporal suggests it', async () => {
    mockActivities.getIntegrationsById.mockResolvedValue(row(3_600_000));
    await expect(refreshTokenWorkflow(args)).resolves.toEqual({ continuedAsNew: args });
    expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(24);
    expect(mockSleep).toHaveBeenCalledTimes(24);

    mockActivities.refreshTokenForCycle.mockClear();
    mockSuggested = true;
    await expect(refreshTokenWorkflow(args)).resolves.toEqual({ continuedAsNew: args });
    expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(1);
  });

  it('replays older histories unchanged: publish-path activity, no immediate refresh, no continue-as-new', async () => {
    mockPatched = false;
    mockActivities.getIntegrationsById.mockResolvedValueOnce(row(-60_000));
    await expect(refreshTokenWorkflow(args)).resolves.toBe(false);
    expect(mockActivities.refreshToken).not.toHaveBeenCalled();

    mockActivities.getIntegrationsById.mockReset()
      .mockResolvedValueOnce(row(3_600_000)).mockResolvedValueOnce(row(3_600_000))
      .mockResolvedValueOnce(null);
    await expect(refreshTokenWorkflow(args)).resolves.toBe(false);
    expect(mockActivities.refreshToken).toHaveBeenCalledTimes(1);
    expect(mockActivities.refreshTokenForCycle).not.toHaveBeenCalled();
    expect(mockContinueAsNew).not.toHaveBeenCalled();
  });
});
