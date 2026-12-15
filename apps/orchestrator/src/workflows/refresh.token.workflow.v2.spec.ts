// DappGo patch: the second refresh cycle uses its own activity (boolean result,
// passing errors retried), refreshes an already expired token now, and continues
// as new every 24 passes. The first version's file stays as it was.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const mockActivities = {
  getIntegrationsById: jest.fn(),
  refreshTokenForCycle: jest.fn(),
};
let mockSuggested = false;
const mockSleep = jest.fn(async (_ms: number) => {});
const mockContinueAsNew = jest.fn(async (args: unknown) => ({ continuedAsNew: args }));
jest.mock('@temporalio/workflow', () => ({
  proxyActivities: () => mockActivities,
  sleep: (ms: number) => mockSleep(ms),
  workflowInfo: () => ({ continueAsNewSuggested: mockSuggested }),
  continueAsNew: (args: unknown) => mockContinueAsNew(args),
}));
import { refreshTokenWorkflowV2 } from './refresh.token.workflow.v2';

const row = (expiresInMs: number, extra = {}) => ({
  id: 'i', deletedAt: null as Date | null, inBetweenSteps: false, refreshNeeded: false,
  tokenExpiration: new Date(Date.now() + expiresInMs), ...extra,
});
const args = { organizationId: 'o', integrationId: 'i' };

describe('refreshTokenWorkflowV2', () => {
  beforeEach(() => {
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
    await expect(refreshTokenWorkflowV2(args)).resolves.toBe(false);
    expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(1);
    expect(mockSleep).toHaveBeenCalledTimes(1);
  });

  it('ends after one attempt when the expiry did not move or the channel got flagged', async () => {
    for (const after of [row(-1_000), row(3_600_000, { refreshNeeded: true })]) {
      mockActivities.getIntegrationsById.mockReset().mockResolvedValueOnce(row(-60_000)).mockResolvedValueOnce(after);
      mockActivities.refreshTokenForCycle.mockReset();
      await expect(refreshTokenWorkflowV2(args)).resolves.toBe(false);
      expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(1);
    }
    expect(mockSleep).not.toHaveBeenCalled();
  });

  it('continues as new after 24 passes, or when Temporal suggests it', async () => {
    mockActivities.getIntegrationsById.mockResolvedValue(row(3_600_000));
    await expect(refreshTokenWorkflowV2(args)).resolves.toEqual({ continuedAsNew: args });
    expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(24);
    expect(mockSleep).toHaveBeenCalledTimes(24);

    mockActivities.refreshTokenForCycle.mockClear();
    mockSuggested = true;
    await expect(refreshTokenWorkflowV2(args)).resolves.toEqual({ continuedAsNew: args });
    expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(1);
  });

  it('is a type of its own, next to an unchanged first version', () => {
    const index = readFileSync(join(__dirname, 'index.ts'), 'utf8');
    expect(index).toContain("'./refresh.token.workflow';");
    expect(index).toContain("'./refresh.token.workflow.v2';");
    const first = readFileSync(join(__dirname, 'refresh.token.workflow.ts'), 'utf8');
    expect(first).not.toMatch(/patched|refreshTokenForCycle|continueAsNew/);
  });
});
