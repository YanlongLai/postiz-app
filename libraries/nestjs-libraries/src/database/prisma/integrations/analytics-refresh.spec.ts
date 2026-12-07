// Channel analytics is a read: a failed token refresh on this path must not
// flag the channel (the post workflow skips channels with refreshNeeded) or
// notify. IntegrationService and RefreshIntegrationService are real.
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository',
  () => ({ IntegrationRepository: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/autopost/autopost.repository',
  () => ({ AutopostRepository: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service',
  () => ({ NotificationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}) },
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: jest.fn(async () => null), set: jest.fn(async () => 'OK') },
}));
jest.mock('@gitroom/helpers/utils/timer', () => ({
  timer: jest.fn(async () => {}),
}));
jest.mock('nestjs-temporal-core', () => ({ TemporalService: class {} }));

import { Organization } from '@prisma/client';
import { IntegrationService } from './integration.service';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';

const HOUR = 60 * 60 * 1000;
const org = { id: 'org' } as Organization;
const analytics = [
  { label: 'Views', percentageChange: 0, data: [{ total: '1', date: 'today' }] },
];

describe('channel analytics token refresh', () => {
  let provider: { refreshToken: jest.Mock; analytics: jest.Mock };
  let repository: {
    getIntegrationById: jest.Mock;
    createOrUpdateIntegration: jest.Mock;
    refreshNeeded: jest.Mock;
    disconnectChannel: jest.Mock;
  };
  let notifications: { inAppNotification: jest.Mock };
  let service: IntegrationService;
  let tokenExpiration: Date;

  beforeEach(() => {
    tokenExpiration = new Date(Date.now() - HOUR);
    provider = { refreshToken: jest.fn(), analytics: jest.fn() };
    repository = {
      getIntegrationById: jest.fn(async () => ({
        id: 'integration',
        organizationId: 'org',
        type: 'social',
        internalId: 'channel',
        rootInternalId: 'channel',
        providerIdentifier: 'youtube',
        name: 'Channel',
        token: 'old-token',
        refreshToken: 'old-refresh',
        tokenExpiration,
      })),
      createOrUpdateIntegration: jest.fn(async () => ({})),
      refreshNeeded: jest.fn(async () => ({})),
      disconnectChannel: jest.fn(async () => ({})),
    };
    notifications = { inAppNotification: jest.fn(async () => {}) };
    const manager = { getSocialIntegration: () => provider };
    const refresh: any = new RefreshIntegrationService(
      manager as any,
      null!,
      {} as any
    );
    service = new IntegrationService(
      repository as any,
      null!,
      manager as any,
      notifications as any,
      refresh,
      null!
    );
    refresh._integrationService = service;
  });

  const untouched = () => {
    expect(repository.refreshNeeded).not.toHaveBeenCalled();
    expect(repository.disconnectChannel).not.toHaveBeenCalled();
    expect(notifications.inAppNotification).not.toHaveBeenCalled();
    expect(repository.createOrUpdateIntegration).not.toHaveBeenCalled();
  };

  it('returns no data and leaves the channel untouched when an expired token cannot be refreshed', async () => {
    provider.refreshToken.mockRejectedValue(new Error('503 from provider'));

    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual([]);

    expect(provider.refreshToken).toHaveBeenCalledTimes(1);
    expect(provider.analytics).not.toHaveBeenCalled();
    untouched();
  });

  it('leaves the channel untouched when the retry after a 401 cannot refresh', async () => {
    tokenExpiration = new Date(Date.now() + HOUR);
    provider.analytics.mockRejectedValue(
      new RefreshToken('youtube', '{}', '{}')
    );
    provider.refreshToken.mockRejectedValue(new Error('ETIMEDOUT'));

    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual([]);

    expect(provider.analytics).toHaveBeenCalledTimes(1);
    expect(provider.refreshToken).toHaveBeenCalledTimes(1);
    untouched();
  });

  it('stores a refreshed token and loads analytics with it', async () => {
    provider.refreshToken.mockResolvedValue({
      accessToken: 'new-token',
      refreshToken: 'new-refresh',
      expiresIn: 3600,
    });
    provider.analytics.mockResolvedValue(analytics);

    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual(
      analytics
    );

    expect(repository.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
    expect(
      repository.createOrUpdateIntegration.mock.calls[0].slice(8, 11)
    ).toEqual(['new-token', 'new-refresh', 3600]);
    expect(provider.analytics).toHaveBeenCalledWith('channel', 'new-token', 7);
    expect(repository.refreshNeeded).not.toHaveBeenCalled();
    expect(notifications.inAppNotification).not.toHaveBeenCalled();
  });

  it('still flags the channel and notifies when a non-analytics refresh fails', async () => {
    provider.refreshToken.mockRejectedValue(new Error('ETIMEDOUT'));
    const integration = await repository.getIntegrationById();
    const refresh = (service as any)._refreshIntegrationService;

    expect(await refresh.refresh(integration)).toBe(false);

    expect(repository.refreshNeeded).toHaveBeenCalledWith('org', 'integration');
    expect(notifications.inAppNotification).toHaveBeenCalledTimes(1);
  });
});
