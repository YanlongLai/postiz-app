// DappGo patch: what refreshTokenWorkflowV2 stores in its history is ids, a
// flag and an expiry time, never a token.
jest.mock('@gitroom/nestjs-libraries/database/prisma/integrations/integration.service', () => ({ IntegrationService: class {} }));
jest.mock('@gitroom/nestjs-libraries/integrations/refresh.integration.service', () => ({ RefreshIntegrationService: class {} }));
import { IntegrationsActivity } from './integrations.activity';

const channel = (extra = {}) => ({
  id: 'i', token: 'secret-a', refreshToken: 'secret-r', deletedAt: null as Date | null,
  inBetweenSteps: false, refreshNeeded: false, tokenExpiration: new Date(1_000), ...extra,
});

describe('refresh cycle activities', () => {
  const getIntegrationById = jest.fn();
  const refresh = jest.fn();
  const activity = new IntegrationsActivity({ getIntegrationById } as any, { refresh } as any);
  beforeEach(() => { getIntegrationById.mockReset(); refresh.mockReset(); });

  it('returns the state without any token', async () => {
    getIntegrationById.mockResolvedValue(channel());
    const state = await activity.refreshCycleState('i', 'o');
    expect(state).toEqual({ live: true, expiresAt: 1_000 });
    expect(getIntegrationById).toHaveBeenCalledWith('o', 'i');
  });

  it.each([
    ['missing', null],
    ['deleted', channel({ deletedAt: new Date() })],
    ['between steps', channel({ inBetweenSteps: true })],
    ['flagged', channel({ refreshNeeded: true })],
  ])('never refreshes a %s channel', async (_name, row) => {
    getIntegrationById.mockResolvedValue(row);
    expect((await activity.refreshCycleState('i', 'o')).live).toBe(false);
    expect(await activity.refreshTokenForCycle('i', 'o')).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes the stored channel in cycle mode and returns only a boolean', async () => {
    getIntegrationById.mockResolvedValue(channel());
    refresh.mockResolvedValue({ accessToken: 'secret-b' });
    expect(await activity.refreshTokenForCycle('i', 'o')).toBe(true);
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ id: 'i' }), '', { cycle: true, attempt: 1 });
    refresh.mockRejectedValue(new Error('will retry'));
    await expect(activity.refreshTokenForCycle('i', 'o')).rejects.toThrow('will retry');
  });
});
