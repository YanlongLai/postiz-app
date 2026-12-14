// Channel analytics is a read: it never flags the channel or notifies (the post
// workflow skips channels flagged refreshNeeded). An expired token is only
// renewed through RefreshIntegrationService.refreshForRead, which does neither.
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock('./integration.repository', () => ({
  IntegrationRepository: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/autopost/autopost.repository',
  () => ({ AutopostRepository: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service',
  () => ({ NotificationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}) },
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: jest.fn(async () => null), set: jest.fn(async () => 'OK') },
}));
jest.mock('nestjs-temporal-core', () => ({ TemporalService: class {} }), {
  virtual: true,
});

import { Organization } from '@prisma/client';
import { IntegrationService } from './integration.service';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';

const HOUR = 60 * 60 * 1000;
const org = { id: 'org' } as Organization;
const analytics = [
  { label: 'Views', percentageChange: 0, data: [{ total: '1', date: 'today' }] },
];

describe('channel analytics never flags or notifies about the channel', () => {
  let provider: { refreshToken: jest.Mock; analytics: jest.Mock };
  let repository: Record<string, jest.Mock>;
  let notifications: { inAppNotification: jest.Mock };
  let refresh: {
    refresh: jest.Mock;
    setBetweenSteps: jest.Mock;
    refreshForRead: jest.Mock;
  };
  let service: IntegrationService;
  let tokenExpiration: Date;
  let log: jest.SpyInstance;

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
    tokenExpiration = new Date(Date.now() + HOUR);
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
        token: 'stored-token',
        refreshToken: 'stored-refresh',
        tokenExpiration,
      })),
      createOrUpdateIntegration: jest.fn(),
      refreshNeeded: jest.fn(),
      disconnectChannel: jest.fn(),
      setBetweenRefreshSteps: jest.fn(),
    };
    notifications = { inAppNotification: jest.fn() };
    refresh = {
      refresh: jest.fn(),
      setBetweenSteps: jest.fn(),
      refreshForRead: jest.fn(async () => false as const),
    };
    service = new IntegrationService(
      repository as any,
      null!,
      { getSocialIntegration: () => provider } as any,
      notifications as any,
      refresh as any,
      null!
    );
  });

  afterEach(() => jest.restoreAllMocks());

  const noWrites = () => {
    expect(refresh.refresh).not.toHaveBeenCalled();
    expect(refresh.setBetweenSteps).not.toHaveBeenCalled();
    expect(provider.refreshToken).not.toHaveBeenCalled();
    const { getIntegrationById, ...writes } = repository;
    for (const write of Object.values(writes)) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(notifications.inAppNotification).not.toHaveBeenCalled();
  };

  it('returns no data for an expired token that cannot be renewed, without calling the provider', async () => {
    tokenExpiration = new Date(Date.now() - HOUR);

    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual([]);

    expect(refresh.refreshForRead).toHaveBeenCalledTimes(1);
    expect(provider.analytics).not.toHaveBeenCalled();
    noWrites();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'Analytics skipped for integration integration: token expired'
    );
  });

  it('renews an expired token for the read and loads analytics with it', async () => {
    tokenExpiration = new Date(Date.now() - HOUR);
    refresh.refreshForRead.mockResolvedValue({
      id: 'channel',
      accessToken: 'fresh-token',
      refreshToken: 'fresh-refresh',
      expiresIn: 3600,
    });
    provider.analytics.mockResolvedValue(analytics);

    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual(
      analytics
    );

    expect(refresh.refreshForRead).toHaveBeenCalledTimes(1);
    expect(provider.analytics).toHaveBeenCalledWith(
      'channel', 'fresh-token', 7
    );
    noWrites();
  });

  it('returns no data when the provider rejects the token, without a retry', async () => {
    provider.analytics.mockRejectedValue(
      new RefreshToken('youtube', '{"error":"stored-token"}', '{}')
    );

    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual([]);

    expect(provider.analytics).toHaveBeenCalledTimes(1);
    noWrites();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'Analytics skipped for integration integration: provider rejected the token'
    );
  });

  it('loads analytics with the stored token when it is valid', async () => {
    // A valid token is never renewed by a read.
    provider.analytics.mockResolvedValue(analytics);

    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual(
      analytics
    );

    expect(provider.analytics).toHaveBeenCalledWith('channel', 'stored-token', 7);
    expect(refresh.refreshForRead).not.toHaveBeenCalled();
    noWrites();
  });
});
