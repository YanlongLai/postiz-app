// DappGo patch: the second refresh cycle uses its own activities (ids in, no
// tokens out), refreshes an already expired token now, and continues as new
// every 24 passes. The first version's file stays as it was.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const mockActivities = {
  refreshCycleState: jest.fn(),
  refreshTokenForCycle: jest.fn(),
};
let mockSuggested = false;
let mockPatched = true;
let mockOptions: any;
const mockSleep = jest.fn(async (_ms: number) => {});
const mockContinueAsNew = jest.fn(async (args: unknown) => ({ continuedAsNew: args }));
jest.mock('@temporalio/workflow', () => ({
  proxyActivities: (options: unknown) => {
    mockOptions = options;
    return mockActivities;
  },
  sleep: (ms: number) => mockSleep(ms),
  patched: () => mockPatched,
  workflowInfo: () => ({ continueAsNewSuggested: mockSuggested }),
  continueAsNew: (args: unknown) => mockContinueAsNew(args),
}));
import { refreshTokenWorkflowV2 } from './refresh.token.workflow.v2';

const state = (expiresInMs: number, live = true) => ({ live, expiresAt: Date.now() + expiresInMs });
const args = { organizationId: 'o', integrationId: 'i' };

describe('refreshTokenWorkflowV2', () => {
  beforeEach(() => {
    mockSuggested = false;
    mockPatched = true;
    mockSleep.mockClear();
    mockContinueAsNew.mockClear();
    for (const fn of Object.values(mockActivities)) fn.mockReset();
  });

  it('refreshes an already expired token now, by id, then sleeps until the new expiry', async () => {
    mockActivities.refreshCycleState
      .mockResolvedValueOnce(state(-60_000))
      .mockResolvedValueOnce(state(3_600_000)) // after the refresh
      .mockResolvedValueOnce(state(3_600_000)) // next pass: fresh, sleep
      .mockResolvedValueOnce(state(0, false)); // deleted: the cycle ends
    await expect(refreshTokenWorkflowV2(args)).resolves.toBe(false);
    expect(mockActivities.refreshTokenForCycle.mock.calls).toEqual([['i', 'o'], ['i', 'o']]);
    expect(mockSleep).toHaveBeenCalledTimes(1);
  });

  it('ends after one attempt when the expiry did not move or the channel got flagged', async () => {
    for (const after of [state(-1_000), state(3_600_000, false)]) {
      mockActivities.refreshCycleState.mockReset().mockResolvedValueOnce(state(-60_000)).mockResolvedValueOnce(after);
      mockActivities.refreshTokenForCycle.mockReset();
      await expect(refreshTokenWorkflowV2(args)).resolves.toBe(false);
      expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(1);
    }
    expect(mockSleep).not.toHaveBeenCalled();
  });

  it('continues as new after 24 passes, or when Temporal suggests it', async () => {
    mockActivities.refreshCycleState.mockImplementation(async () => state(3_600_000));
    await expect(refreshTokenWorkflowV2(args)).resolves.toEqual({ continuedAsNew: args });
    expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(24);
    expect(mockSleep).toHaveBeenCalledTimes(24);

    mockActivities.refreshTokenForCycle.mockClear();
    mockSuggested = true;
    await expect(refreshTokenWorkflowV2(args)).resolves.toEqual({ continuedAsNew: args });
    expect(mockActivities.refreshTokenForCycle).toHaveBeenCalledTimes(1);
  });

  it('never gives up on a passing error: no attempt limit, at most 30 minutes between attempts', () => {
    expect(mockOptions.retry.maximumAttempts).toBeUndefined();
    expect(mockOptions.retry.maximumInterval).toBe('30 minutes');
    expect(mockOptions.retry.initialInterval).toBe('10 seconds');
  });

  it('is exported next to the first version, whose file has none of its changes', () => {
    const index = readFileSync(join(__dirname, 'index.ts'), 'utf8');
    expect(index).toContain("'./refresh.token.workflow';");
    expect(index).toContain("'./refresh.token.workflow.v2';");
    const first = readFileSync(join(__dirname, 'refresh.token.workflow.ts'), 'utf8');
    expect(first).not.toMatch(/patched|refreshTokenForCycle|continueAsNew/);
  });

  it('waits at least a minute between refreshes, except in a cycle started before the patch', async () => {
    for (const [patchedNow, expected] of [[true, 60_000], [false, 5_000]] as const) {
      mockPatched = patchedNow;
      mockSleep.mockClear();
      mockActivities.refreshCycleState
        .mockReset()
        .mockResolvedValueOnce({ live: true, expiresAt: Date.now() + 5_000 })
        .mockResolvedValueOnce(state(0, false));
      mockActivities.refreshTokenForCycle.mockReset();
      await expect(refreshTokenWorkflowV2(args)).resolves.toBe(false);
      expect(mockSleep).toHaveBeenCalledTimes(1);
      const slept = mockSleep.mock.calls[0][0];
      expect(slept).toBeGreaterThanOrEqual(expected - 200);
      expect(slept).toBeLessThanOrEqual(expected);
    }
  });
});
