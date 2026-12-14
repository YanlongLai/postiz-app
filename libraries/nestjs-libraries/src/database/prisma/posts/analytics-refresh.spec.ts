// Post analytics is a read: it never refreshes a token and never writes to the
// channel (the post workflow skips channels flagged refreshNeeded). The refresh
// cron and the publish path are the only token writers.
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock('./posts.repository', () => ({ PostsRepository: class {} }));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/media/media.service',
  () => ({ MediaService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/short-linking/short.link.service', () => ({
  ShortLinkService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/openai/openai.service', () => ({
  OpenaiService: class {},
}));
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}) },
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: jest.fn(async () => null), set: jest.fn(async () => 'OK') },
}));
jest.mock('@gitroom/helpers/utils/sanitize.post.content', () => ({
  sanitizePostContent: (value: string) => value,
}));

jest.mock('@gitroom/helpers/utils/count.length', () => ({
  countLength: () => 0,
}));
jest.mock('@sentry/nestjs', () => ({}), { virtual: true });
jest.mock('nestjs-temporal-core', () => ({ TemporalService: class {} }), {
  virtual: true,
});
import { PostsService } from './posts.service';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';

const HOUR = 60 * 60 * 1000;
const analytics = [
  { label: 'Views', percentageChange: 0, data: [{ total: '1', date: 'today' }] },
];

describe('post analytics never refreshes or writes to the channel', () => {
  let provider: { refreshToken: jest.Mock; postAnalytics: jest.Mock };
  let integrations: Record<string, jest.Mock>;
  let refresh: { refresh: jest.Mock; setBetweenSteps: jest.Mock };
  let posts: { getPostById: jest.Mock; updateResolvedRelease: jest.Mock };
  let service: PostsService;
  let tokenExpiration: Date;
  let log: jest.SpyInstance;

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
    tokenExpiration = new Date(Date.now() + HOUR);
    provider = { refreshToken: jest.fn(), postAnalytics: jest.fn() };
    integrations = {
      createOrUpdateIntegration: jest.fn(),
      refreshNeeded: jest.fn(),
      informAboutRefreshError: jest.fn(),
      disconnectChannel: jest.fn(),
      setBetweenRefreshSteps: jest.fn(),
    };
    refresh = { refresh: jest.fn(), setBetweenSteps: jest.fn() };
    // v2.26.1 adds period totals to every analytics result; a read helper,
    // not a write, so it stays out of noWrites().
    Object.defineProperty(integrations, 'withPeriodTotals', {
      enumerable: false,
      value: (data: any) => data,
    });
    posts = {
      getPostById: jest.fn(async () => ({
        id: 'post',
        releaseId: 'release',
        releaseURL: 'https://example.test/release',
        integration: {
          id: 'integration',
          organizationId: 'org',
          internalId: 'channel',
          rootInternalId: 'channel',
          providerIdentifier: 'youtube',
          name: 'Channel',
          token: 'stored-token',
          refreshToken: 'stored-refresh',
          tokenExpiration,
        },
      })),
      updateResolvedRelease: jest.fn(),
    };
    service = new PostsService(
      posts as any,
      { getSocialIntegration: () => provider } as any,
      integrations as any,
      null!,
      null!,
      null!,
      null!,
      refresh as any
    );
  });

  afterEach(() => jest.restoreAllMocks());

  const noWrites = () => {
    expect(refresh.refresh).not.toHaveBeenCalled();
    expect(refresh.setBetweenSteps).not.toHaveBeenCalled();
    expect(provider.refreshToken).not.toHaveBeenCalled();
    for (const write of Object.values(integrations)) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(posts.updateResolvedRelease).not.toHaveBeenCalled();
  };

  it('returns no data for an expired token, without calling the provider', async () => {
    tokenExpiration = new Date(Date.now() - HOUR);

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual([]);

    expect(provider.postAnalytics).not.toHaveBeenCalled();
    noWrites();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'Post analytics skipped for integration integration: token expired'
    );
  });

  it('returns no data when the provider rejects the token, without a retry', async () => {
    provider.postAnalytics.mockRejectedValue(
      new RefreshToken('youtube', '{"error":"stored-token"}', '{}')
    );

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual([]);

    expect(provider.postAnalytics).toHaveBeenCalledTimes(1);
    noWrites();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'Post analytics skipped for integration integration: provider rejected the token'
    );
  });

  it('loads analytics with the stored token when it is valid', async () => {
    provider.postAnalytics.mockResolvedValue(analytics);

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual(
      analytics
    );

    expect(provider.postAnalytics).toHaveBeenCalledWith(
      'channel',
      'stored-token',
      'release',
      7,
      // v2.26.1 also passes the stored channel
      expect.objectContaining({ id: 'integration', token: 'stored-token' })
    );
    noWrites();
  });

  it('loads Meta analytics past the stored 59-day expiry (noRefreshBeforeCall)', async () => {
    tokenExpiration = new Date(Date.now() - 100 * 24 * HOUR);
    (provider as any).noRefreshBeforeCall = true;
    provider.postAnalytics.mockResolvedValue(analytics);

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual(
      analytics.map((metric: any) => expect.objectContaining(metric))
    );

    expect(provider.postAnalytics).toHaveBeenCalledTimes(1);
    noWrites();
  });
});
