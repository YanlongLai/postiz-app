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

import { Integration } from '@prisma/client';
import { RefreshIntegrationService } from './refresh.integration.service';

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
    refreshNeeded: jest.Mock;
    informAboutRefreshError: jest.Mock;
  };
  let service: RefreshIntegrationService;

  beforeEach(() => {
    provider = { refreshToken: jest.fn() };
    database = {
      createOrUpdateIntegration: jest.fn(async () => ({})),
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
});
