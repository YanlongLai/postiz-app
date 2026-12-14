// The refresh cron and the publish path are the only token writers. These
// tests pin what a refresh does there; persistence, providers and Temporal are
// mocked, the refresh service is real.
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock('nestjs-temporal-core', () => ({ TemporalService: class {} }), {
  virtual: true,
});
// The re-read waits 1 s and 2 s in production; a tenth of that here.
jest.mock('@gitroom/helpers/utils/timer', () => ({
  timer: jest.fn(
    (ms: number) => new Promise((resolve) => setTimeout(resolve, ms / 10))
  ),
}));

import { Integration } from '@prisma/client';
import { RefreshIntegrationService } from './refresh.integration.service';
import { timer } from '@gitroom/helpers/utils/timer';

describe('RefreshIntegrationService', () => {
  const integration = {
    id: 'integration',
    organizationId: 'org',
    internalId: 'channel',
    rootInternalId: 'channel',
    providerIdentifier: 'youtube',
    name: 'Channel',
    token: 'old-token',
    refreshToken: 'old-refresh',
    tokenExpiration: new Date(Date.now() - 60_000),
  } as Integration;
  let provider: { refreshToken: jest.Mock };
  let database: {
    createOrUpdateIntegration: jest.Mock;
    getIntegrationById: jest.Mock;
    refreshNeeded: jest.Mock;
    informAboutRefreshError: jest.Mock;
  };
  let service: RefreshIntegrationService;

  beforeEach(() => {
    (timer as jest.Mock).mockClear();
    provider = { refreshToken: jest.fn() };
    database = {
      createOrUpdateIntegration: jest.fn(async () => ({})),
      // No other refresh ran: the stored row still holds the same tokens.
      getIntegrationById: jest.fn(async () => ({
        ...integration,
        refreshNeeded: false,
        inBetweenSteps: false,
        deletedAt: null,
      })),
      refreshNeeded: jest.fn(async () => ({})),
      informAboutRefreshError: jest.fn(async () => {}),
    };
    service = new RefreshIntegrationService(
      { getSocialIntegration: () => provider } as any,
      database as any,
      {} as any
    );
  });

  it.each([
    ['a timeout', () => Promise.reject(new Error('ETIMEDOUT'))],
    ['an empty token', () => Promise.resolve({ accessToken: '' })],
  ])('flags the channel and notifies when %s fails a refresh', async (_name, result) => {
    provider.refreshToken.mockImplementation(result);

    expect(await service.refresh(integration, 'token expired')).toBe(false);

    expect(provider.refreshToken).toHaveBeenCalledWith('old-refresh');
    expect(database.refreshNeeded).toHaveBeenCalledWith('org', 'integration');
    expect(database.informAboutRefreshError).toHaveBeenCalledWith(
      'org',
      integration,
      'token expired',
      expect.stringContaining('The provider did not accept the stored sign-in')
    );
    expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
    // It re-read the channel three times (waiting 1 s, then 2 s) first.
    expect(database.getIntegrationById).toHaveBeenCalledTimes(3);
    expect((timer as jest.Mock).mock.calls).toEqual([[1000], [2000]]);
  });

  it('does not re-read a channel that is already flagged', async () => {
    provider.refreshToken.mockRejectedValue(new Error('invalid_grant'));
    database.getIntegrationById.mockResolvedValue({
      ...integration,
      refreshNeeded: true,
      inBetweenSteps: false,
      deletedAt: null,
    });

    expect(await service.refresh(integration)).toBe(false);

    expect(database.getIntegrationById).toHaveBeenCalledTimes(1);
    expect(timer).not.toHaveBeenCalled();
    expect(database.refreshNeeded).toHaveBeenCalledWith('org', 'integration');
  });

  it('stores the new token after a successful refresh', async () => {
    const refreshed = {
      accessToken: 'new-token',
      refreshToken: 'new-refresh',
      expiresIn: 3600,
    };
    provider.refreshToken.mockResolvedValue(refreshed);

    expect(await service.refresh(integration)).toEqual(refreshed);

    expect(database.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
    expect(database.createOrUpdateIntegration.mock.calls[0].slice(8)).toEqual([
      'new-token',
      'new-refresh',
      3600,
    ]);
    expect(database.refreshNeeded).not.toHaveBeenCalled();
    expect(database.informAboutRefreshError).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an expired pair',
      { token: 'other-token', refreshToken: 'other-refresh', tokenExpiration: new Date(Date.now() - 1000) },
    ],
    [
      'the same access token it already holds',
      { token: 'old-token', refreshToken: 'other-refresh', tokenExpiration: new Date(Date.now() + 3_600_000) },
    ],
    [
      'the same refresh token it already sent',
      { token: 'other-token', refreshToken: 'old-refresh', tokenExpiration: new Date(Date.now() + 3_600_000) },
    ],
    [
      'another account',
      { internalId: 'other-channel', token: 'other-token', refreshToken: 'other-refresh', tokenExpiration: new Date(Date.now() + 3_600_000) },
    ],
  ])('does not reuse %s and flags the channel', async (_name, stored) => {
    provider.refreshToken.mockRejectedValue(new Error('invalid_grant'));
    database.getIntegrationById.mockResolvedValue({
      ...integration,
      refreshNeeded: false,
      inBetweenSteps: false,
      deletedAt: null,
      ...stored,
    });

    expect(await service.refresh(integration)).toBe(false);

    expect(database.getIntegrationById).toHaveBeenCalledTimes(3);
    expect(database.refreshNeeded).toHaveBeenCalledWith('org', 'integration');
    expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
  });

  it('a second concurrent TikTok refresh reuses the tokens the first one stored', async () => {
    // TikTok issues a new refresh token on every refresh and revokes the old
    // one at once. Both flows read the channel before either refreshed, so
    // both send the same refresh token; only the first one is accepted.
    const tiktok = {
      ...integration,
      providerIdentifier: 'tiktok',
      profile: 'dappgo',
      picture: '',
    } as Integration;
    const row: any = {
      ...tiktok,
      refreshNeeded: false,
      inBetweenSteps: false,
      deletedAt: null,
    };
    database.getIntegrationById.mockImplementation(async () => ({ ...row }));
    database.createOrUpdateIntegration.mockImplementation(
      async (...args: any[]) => {
        const [token, refreshToken, expiresIn] = args.slice(8);
        row.token = token;
        row.refreshToken = refreshToken;
        row.tokenExpiration = new Date(Date.now() + expiresIn * 1000);
        return row;
      }
    );
    const valid = new Set(['old-refresh']);
    let issued = 0;
    provider.refreshToken.mockImplementation(async (refreshToken: string) => {
      if (!valid.delete(refreshToken)) {
        throw new Error('invalid_grant: refresh token is revoked');
      }
      issued++;
      valid.add(`new-refresh-${issued}`);
      // The token exchange is followed by the user-info lookup, so the
      // tokens are stored a little later than the second flow fails.
      await new Promise((resolve) => setTimeout(resolve, 150));
      return {
        id: 'channel',
        name: 'Channel',
        username: 'dappgo',
        picture: '',
        accessToken: `new-token-${issued}`,
        refreshToken: `new-refresh-${issued}`,
        expiresIn: 23 * 60 * 60,
      };
    });

    const [first, second] = await Promise.all([
      service.refresh(tiktok, 'post'),
      service.refresh(tiktok, 'analytics'),
    ]);

    expect(provider.refreshToken.mock.calls).toEqual([
      ['old-refresh'],
      ['old-refresh'],
    ]);
    expect(issued).toBe(1);
    expect(first).toMatchObject({
      accessToken: 'new-token-1',
      refreshToken: 'new-refresh-1',
    });
    expect(second).toMatchObject({
      accessToken: 'new-token-1',
      refreshToken: 'new-refresh-1',
    });
    // The stored refresh token is the one TikTok still accepts.
    expect(row.refreshToken).toBe('new-refresh-1');
    expect(valid.has(row.refreshToken)).toBe(true);
    expect(row.token).toBe('new-token-1');
    expect(database.refreshNeeded).not.toHaveBeenCalled();
    expect(database.informAboutRefreshError).not.toHaveBeenCalled();
  });

  describe('refreshForRead (analytics)', () => {
    let reader: RefreshIntegrationService;
    let readProvider: {
      refreshToken: jest.Mock;
      refreshCron?: boolean;
      reConnect?: jest.Mock;
    };

    beforeEach(() => {
      readProvider = { refreshToken: jest.fn() };
      reader = new RefreshIntegrationService(
        { getSocialIntegration: () => readProvider } as any,
        database as any,
        {} as any
      );
    });

    it('renews and stores the token of a provider without a refresh cron', async () => {
      readProvider.refreshToken.mockResolvedValue({
        id: 'channel',
        accessToken: 'new-token',
        refreshToken: 'new-refresh',
        expiresIn: 3600,
      });

      const result = await reader.refreshForRead(integration);

      expect(result && result.accessToken).toBe('new-token');
      expect(database.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
      expect(
        database.createOrUpdateIntegration.mock.calls[0].slice(8, 11)
      ).toEqual(['new-token', 'new-refresh', 3600]);
      expect(database.refreshNeeded).not.toHaveBeenCalled();
      expect(database.informAboutRefreshError).not.toHaveBeenCalled();
    });

    it('leaves a provider with a refresh cron to its cron', async () => {
      readProvider.refreshCron = true;

      expect(await reader.refreshForRead(integration)).toBe(false);

      expect(readProvider.refreshToken).not.toHaveBeenCalled();
      expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
    });

    it('a failed refresh neither flags the channel nor notifies', async () => {
      readProvider.refreshToken.mockRejectedValue(new Error('invalid_grant'));
      jest.spyOn(console, 'error').mockImplementation(() => {});

      expect(await reader.refreshForRead(integration)).toBe(false);

      expect(database.refreshNeeded).not.toHaveBeenCalled();
      expect(database.informAboutRefreshError).not.toHaveBeenCalled();
      expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
    });

    it('a failed channel lookup after a good refresh returns no token and writes nothing', async () => {
      readProvider.refreshToken.mockResolvedValue({
        id: 'google-user',
        accessToken: 'new-token',
        refreshToken: 'new-refresh',
        expiresIn: 3600,
      });
      readProvider.reConnect = jest.fn(async () => {
        throw new Error('Channel not found');
      });
      jest.spyOn(console, 'log').mockImplementation(() => {});

      expect(
        await reader.refreshForRead({
          ...integration,
          rootInternalId: 'google-user',
        } as Integration)
      ).toBe(false);

      expect(database.refreshNeeded).not.toHaveBeenCalled();
      expect(database.informAboutRefreshError).not.toHaveBeenCalled();
      expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
    });
  });

  it('setBetweenSteps names the channel lookup as the failed step', async () => {
    const between = {
      ...database,
      setBetweenRefreshSteps: jest.fn(async () => ({})),
    };
    const steps = new RefreshIntegrationService(
      { getSocialIntegration: () => provider } as any,
      between as any,
      {} as any
    );

    await steps.setBetweenSteps(integration, 'cause', 'Channel not found');

    expect(between.setBetweenRefreshSteps).toHaveBeenCalledWith('integration');
    expect(between.informAboutRefreshError).toHaveBeenCalledWith(
      'org',
      integration,
      'cause',
      'The sign-in was renewed, but the channel could not be confirmed with the provider (Channel not found)'
    );
  });
});
