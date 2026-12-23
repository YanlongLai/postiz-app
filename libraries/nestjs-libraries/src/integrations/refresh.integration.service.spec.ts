// The refresh cron and the publish path are the only token writers. These
// tests pin what a refresh does there; persistence, providers and Temporal are
// mocked, the refresh service is real.
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
  socialIntegrationList: [
    { identifier: 'youtube', refreshCron: true },
    { identifier: 'threads', refreshCron: true },
    { identifier: 'x' },
  ],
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
    (ms: number) => new Promise((resolve) => setTimeout(resolve, ms >= 10_000 ? 0 : ms / 10))
  ),
}));

import { Integration } from '@prisma/client';
import {
  isDefinitiveRefreshError,
  RefreshIntegrationService,
} from './refresh.integration.service';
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
    liveIntegrationsOf?: jest.Mock;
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
      'token expired'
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
    expect(database.createOrUpdateIntegration.mock.calls[0].slice(8, 11)).toEqual([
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

  // DappGo patch: a successful refresh makes sure the refresh cycle runs,
  // without ever replacing a running cycle (it calls refresh() itself), and
  // without waiting for Temporal.
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('starts the refresh cycle with USE_EXISTING after a successful refresh', async () => {
    const start = jest.fn(async () => ({}));
    const cycled = new RefreshIntegrationService(
      { getSocialIntegration: () => ({ ...provider, refreshCron: true }) } as any,
      database as any,
      { client: { getRawClient: () => ({ workflow: { start } }) } } as any
    );
    provider.refreshToken.mockResolvedValue({ accessToken: 'new', refreshToken: 'old-refresh', expiresIn: 3600 });
    expect(await cycled.refresh(integration)).toMatchObject({ accessToken: 'new' });
    await flush();
    expect(start).toHaveBeenCalledWith('refreshTokenWorkflowV2', {
      workflowId: 'refresh_integration',
      args: [{ integrationId: 'integration', organizationId: 'org' }],
      taskQueue: 'main',
      workflowIdConflictPolicy: 'USE_EXISTING',
    });
  });

  it('a hanging or failing Temporal never delays or fails the refresh; providers without a cycle start none', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    provider.refreshToken.mockResolvedValue({ accessToken: 'new', refreshToken: 'old-refresh', expiresIn: 3600 });
    const hanging = new RefreshIntegrationService(
      { getSocialIntegration: () => ({ ...provider, refreshCron: true }) } as any,
      database as any,
      { client: { getRawClient: () => ({ workflow: { start: () => new Promise(() => undefined) } }) } } as any
    );
    expect(await hanging.refresh(integration)).toMatchObject({ accessToken: 'new' });
    const failing = new RefreshIntegrationService(
      { getSocialIntegration: () => ({ ...provider, refreshCron: true }) } as any,
      database as any,
      { client: { getRawClient: () => ({ workflow: { start: async () => { throw new Error('temporal down'); } } }) } } as any
    );
    expect(await failing.refresh(integration)).toMatchObject({ accessToken: 'new' });
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
    const none = jest.fn();
    const noCycle = new RefreshIntegrationService(
      { getSocialIntegration: () => provider } as any,
      database as any,
      { client: { getRawClient: () => ({ workflow: { start: none } }) } } as any
    );
    expect(await noCycle.refresh(integration)).toMatchObject({ accessToken: 'new' });
    await flush();
    expect(none).not.toHaveBeenCalled();
    expect(await service.ensureRefreshWorkflow('org', 'x', { refreshCron: true } as any)).toBe(false); // no Temporal client
    warn.mockRestore();
  });

  it.each([
    ['a Google 503', new Error('Request failed with status code 503')],
    // the server's own OAuth app credentials are wrong: never flag every user's channel
    ['invalid_client', Object.assign(new Error('Request failed with status code 401'), { response: { data: { error: 'invalid_client' } } })],
  ])('in the refresh cycle %s is thrown for a retry and never flags the channel', async (_name, error) => {
    provider.refreshToken.mockRejectedValue(error);
    await expect(service.refresh(integration, '', { cycle: true })).rejects.toThrow('will retry');
    expect(database.refreshNeeded).not.toHaveBeenCalled();
    expect(database.informAboutRefreshError).not.toHaveBeenCalled();
  });

  it.each([
    ['Threads RefreshToken failure', Object.assign(new Error('Threads access token expired'), { type: 'refresh_token' })],
    ['a Disconnect failure', Object.assign(new Error('daily cap'), { type: 'disconnect' })],
    ['Meta code 190 in the failure details', Object.assign(new Error('Unknown Error'), { details: [{ json: '{"error":{"type":"OAuthException","code":190}}' }] })],
    ['invalid_grant message', Object.assign(new Error('invalid_grant'), {})],
    ['invalid_grant body', Object.assign(new Error('Request failed with status code 400'), { response: { data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } } })],
  ])('in the refresh cycle a definitive OAuth answer (%s) still flags the channel', async (_name, error) => {
    provider.refreshToken.mockRejectedValue(error);
    expect(await service.refresh(integration, '', { cycle: true })).toBe(false);
    expect(database.refreshNeeded).toHaveBeenCalledWith('org', 'integration');
  });

  it('the refresh cycle keeps the stored picture instead of storing another copy', async () => {
    provider.refreshToken.mockResolvedValue({ accessToken: 'new-a', refreshToken: 'new-r', expiresIn: 3600 });
    const withPicture = { ...integration, picture: 'https://example.com/p.png' };
    await service.refresh(withPicture, '', { cycle: true });
    expect(database.createOrUpdateIntegration.mock.calls.at(-1)[4]).toBeUndefined();
    await service.refresh(withPicture);
    expect(database.createOrUpdateIntegration.mock.calls.at(-1)[4]).toBe('https://example.com/p.png');
  });

  it('at boot it starts a cycle for every live channel of a provider with one', async () => {
    const start = jest.fn(async () => ({}));
    database.liveIntegrationsOf = jest.fn(async () => [
      { id: 'yt-1', organizationId: 'org', providerIdentifier: 'youtube' },
      { id: 'yt-2', organizationId: 'org', providerIdentifier: 'youtube' },
    ]);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const booted = new RefreshIntegrationService(
      { getSocialIntegration: () => ({ refreshCron: true }) } as any,
      database as any,
      { client: { getRawClient: () => ({ workflow: { start } }) } } as any
    );
    expect(await booted.ensureAllRefreshWorkflows()).toBe(2);
    expect(database.liveIntegrationsOf).toHaveBeenCalledWith(['youtube', 'threads']);
    expect(start.mock.calls.map((c: any[]) => c[1].workflowId)).toEqual(['refresh_yt-1', 'refresh_yt-2']);
    log.mockRestore();
  });

  describe('DappGo 12-22: the four known gaps of the token fixes', () => {
    const bare = (code: number, extra = '') =>
      Object.assign(new Error('Request failed'), {
        details: [{ json: `{"error":{"type":"OAuthException","code":${code}${extra}}}` }],
      });

    it('a bare OAuthException is called again twice in the same attempt; a third in a row flags', async () => {
      expect(isDefinitiveRefreshError(bare(100))).toBe(false);
      expect(isDefinitiveRefreshError(bare(190))).toBe(true);

      provider.refreshToken.mockRejectedValue(bare(100));
      expect(await service.refresh(integration, '', { cycle: true })).toBe(false);
      expect(provider.refreshToken).toHaveBeenCalledTimes(3);
      expect((timer as jest.Mock).mock.calls.slice(0, 2)).toEqual([[10_000], [30_000]]);
      expect(database.refreshNeeded).toHaveBeenCalledTimes(1);
      expect(database.informAboutRefreshError).toHaveBeenCalledTimes(1);
    });

    it('a bare OAuthException that clears on the next call stores the new token', async () => {
      provider.refreshToken
        .mockRejectedValueOnce(bare(100))
        .mockResolvedValueOnce({ accessToken: 'new-token', refreshToken: 'r', expiresIn: 3599 });
      expect(await service.refresh(integration, '', { cycle: true })).toMatchObject({ accessToken: 'new-token' });
      expect(provider.refreshToken).toHaveBeenCalledTimes(2);
      expect(database.refreshNeeded).not.toHaveBeenCalled();
    });

    it.each([
      ['a rate limit (code 4)', bare(4)],
      ['a rate limit (code 613)', bare(613)],
      ['a transient error', bare(100, ',"is_transient":true')],
      ['a timeout', new Error('ETIMEDOUT')],
    ])('%s is left to Temporal: thrown at once, never flags', async (_n, err) => {
      provider.refreshToken.mockRejectedValue(err);
      await expect(service.refresh(integration, '', { cycle: true })).rejects.toThrow('will retry');
      expect(provider.refreshToken).toHaveBeenCalledTimes(1);
      expect(database.refreshNeeded).not.toHaveBeenCalled();
    });

    it('outside the cycle a bare OAuthException is called once, as before', async () => {
      provider.refreshToken.mockRejectedValue(bare(100));
      expect(await service.refresh(integration, 'token expired')).toBe(false);
      expect(provider.refreshToken).toHaveBeenCalledTimes(1);
    });

    it('keeps the new YouTube token when the channel lookup after the refresh fails', async () => {
      const reConnect = jest.fn(async () => {
        throw new Error('Request failed with status code 503');
      });
      Object.assign(provider, { reConnect, reConnectKeepsRefreshedToken: true });
      provider.refreshToken.mockResolvedValue({
        accessToken: 'new-token',
        refreshToken: 'old-refresh',
        expiresIn: 3599,
        id: 'google-account',
        name: 'Google account',
      });
      const brand = { ...integration, rootInternalId: 'google-account' } as Integration;

      const result = await service.refresh(brand, '', { cycle: true });

      expect(reConnect).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ accessToken: 'new-token', id: 'channel', name: 'Channel' });
      const stored = database.createOrUpdateIntegration.mock.calls[0];
      expect(stored).toContain('new-token');
      expect(stored).toContain('channel');
      expect(database.refreshNeeded).not.toHaveBeenCalled();
    });

    it('YouTube "Channel not found" (the account lost the channel): the cycle flags it once, publish still fails', async () => {
      Object.assign(provider, {
        reConnectKeepsRefreshedToken: true,
        reConnect: jest.fn(async () => {
          throw new Error('Channel not found: the chosen Google account owns no YouTube channel, not channel.');
        }),
      });
      provider.refreshToken.mockResolvedValue({ accessToken: 'new-token', refreshToken: 'r', expiresIn: 3599 });
      const brand = { ...integration, rootInternalId: 'google-account' } as Integration;
      expect(await service.refresh(brand, '', { cycle: true })).toBe(false);
      expect(database.refreshNeeded).toHaveBeenCalledTimes(1);
      expect(database.informAboutRefreshError).toHaveBeenCalledTimes(1);
      await expect(service.refresh(brand, 'token expired')).rejects.toThrow('Channel not found');
      expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
    });

    it('a provider without that flag still fails the refresh when the lookup fails', async () => {
      Object.assign(provider, {
        reConnect: jest.fn(async () => {
          throw new Error('Page not found');
        }),
      });
      provider.refreshToken.mockResolvedValue({ accessToken: 'user-token', refreshToken: 'r', expiresIn: 3599 });
      const page = { ...integration, rootInternalId: 'user' } as Integration;
      await expect(service.refresh(page, '', { cycle: true })).rejects.toThrow('Page not found');
      expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
    });

    it.each([
      ['an empty refresh token', { ...integration, refreshToken: '' } as Integration, undefined],
      [
        'deleted_client',
        integration,
        Object.assign(new Error('deleted_client'), {
          response: { data: { error: 'deleted_client', error_description: 'The OAuth client was deleted.' } },
        }),
      ],
      ['no refresh token set', integration, new Error('No refresh token is set.')],
    ])('the cycle flags a dead channel (%s) and tells its owner once, instead of retrying', async (_n, row, err) => {
      if (err) provider.refreshToken.mockRejectedValue(err);

      expect(await service.refresh(row, '', { cycle: true })).toBe(false);

      if (!err) expect(provider.refreshToken).not.toHaveBeenCalled();
      expect(database.refreshNeeded).toHaveBeenCalledTimes(1);
      expect(database.informAboutRefreshError).toHaveBeenCalledTimes(1);
    });

    it('invalid_client (the server app credentials) still never flags a channel', () => {
      expect(
        isDefinitiveRefreshError({ response: { data: { error: 'invalid_client' } }, message: 'invalid_client' })
      ).toBe(false);
    });
  });
});
