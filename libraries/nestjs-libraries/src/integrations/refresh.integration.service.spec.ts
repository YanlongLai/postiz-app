// Unit tests for the refresh side effects; persistence, providers and Temporal
// are mocked, the refresh service is real.
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock('nestjs-temporal-core', () => ({ TemporalService: class {} }));

import { Integration } from '@prisma/client';
import { RefreshIntegrationService } from './refresh.integration.service';

describe('RefreshIntegrationService failure side effects', () => {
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
  ])(
    'leaves the channel untouched when %s fails a refresh with markOnFailure=false',
    async (_name, result) => {
      provider.refreshToken.mockImplementation(result);

      expect(await service.refresh(integration, '', false)).toBe(false);

      expect(provider.refreshToken).toHaveBeenCalledWith('old-refresh');
      expect(database.refreshNeeded).not.toHaveBeenCalled();
      expect(database.informAboutRefreshError).not.toHaveBeenCalled();
      expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
    }
  );

  it('still flags the channel and notifies by default', async () => {
    provider.refreshToken.mockRejectedValue(new Error('ETIMEDOUT'));

    expect(await service.refresh(integration)).toBe(false);

    expect(database.refreshNeeded).toHaveBeenCalledWith('org', 'integration');
    expect(database.informAboutRefreshError).toHaveBeenCalledWith(
      'org',
      integration,
      ''
    );
    expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
  });

  it('keeps the failure cause on the default path', async () => {
    provider.refreshToken.mockRejectedValue(new Error('ETIMEDOUT'));

    expect(await service.refresh(integration, 'token expired')).toBe(false);

    expect(database.refreshNeeded).toHaveBeenCalledTimes(1);
    expect(database.informAboutRefreshError).toHaveBeenCalledWith(
      'org',
      integration,
      'token expired'
    );
  });

  it.each([[undefined], [false]])(
    'stores the new token after a successful refresh (markOnFailure=%s)',
    async (markOnFailure) => {
      const refreshed = {
        accessToken: 'new-token',
        refreshToken: 'new-refresh',
        expiresIn: 3600,
      };
      provider.refreshToken.mockResolvedValue(refreshed);

      expect(await service.refresh(integration, '', markOnFailure)).toEqual(
        refreshed
      );

      expect(database.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
      expect(database.createOrUpdateIntegration).toHaveBeenCalledWith(
        undefined,
        false,
        'org',
        'Channel',
        undefined,
        'social',
        'channel',
        'youtube',
        'new-token',
        'new-refresh',
        3600
      );
      expect(database.refreshNeeded).not.toHaveBeenCalled();
      expect(database.informAboutRefreshError).not.toHaveBeenCalled();
    }
  );
});
