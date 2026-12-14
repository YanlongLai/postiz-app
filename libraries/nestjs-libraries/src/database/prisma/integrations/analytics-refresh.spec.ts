// Channel analytics is a read: it never refreshes a token and never writes to
// the channel (the post workflow skips channels flagged refreshNeeded). The
// refresh cron and the publish path are the only token writers.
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

describe('channel analytics never refreshes or writes to the channel', () => {
  let provider: { refreshToken: jest.Mock; analytics: jest.Mock };
  let repository: Record<string, jest.Mock>;
  let notifications: { inAppNotification: jest.Mock };
  let refresh: { refresh: jest.Mock; setBetweenSteps: jest.Mock };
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
    refresh = { refresh: jest.fn(), setBetweenSteps: jest.fn() };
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

  it('returns no data for an expired token, without calling the provider', async () => {
    tokenExpiration = new Date(Date.now() - HOUR);

    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual([]);

    expect(provider.analytics).not.toHaveBeenCalled();
    noWrites();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'Analytics skipped for integration integration: token expired'
    );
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
    provider.analytics.mockResolvedValue(analytics);

    // v2.26.1 adds a period total to each metric
    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual(
      analytics.map((metric: any) => expect.objectContaining(metric))
    );

    expect(provider.analytics).toHaveBeenCalledWith('channel', 'stored-token', 7);
    noWrites();
  });

  it('loads Meta analytics past the stored 59-day expiry (noRefreshBeforeCall)', async () => {
    tokenExpiration = new Date(Date.now() - 100 * 24 * HOUR);
    (provider as any).noRefreshBeforeCall = true;
    provider.analytics.mockResolvedValue(analytics);

    expect(await service.checkAnalytics(org, 'integration', '7')).toEqual(
      analytics.map((metric: any) => expect.objectContaining(metric))
    );

    expect(provider.analytics).toHaveBeenCalledTimes(1);
    noWrites();
  });
});
