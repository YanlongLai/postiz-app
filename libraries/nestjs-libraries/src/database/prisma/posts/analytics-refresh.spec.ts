// Post analytics is a read: it never flags the channel or notifies (the post
// workflow skips channels flagged refreshNeeded). An expired token is only
// renewed through RefreshIntegrationService.refreshForRead, which does neither.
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

describe('post analytics never flags or notifies about the channel', () => {
  let provider: { refreshToken: jest.Mock; postAnalytics: jest.Mock };
  let integrations: Record<string, jest.Mock>;
  let refresh: {
    refresh: jest.Mock;
    setBetweenSteps: jest.Mock;
    refreshForRead: jest.Mock;
  };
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
    refresh = {
      refresh: jest.fn(),
      setBetweenSteps: jest.fn(),
      refreshForRead: jest.fn(async () => false as const),
    };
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

  it('returns no data for an expired token that cannot be renewed, without calling the provider', async () => {
    tokenExpiration = new Date(Date.now() - HOUR);

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual([]);

    expect(refresh.refreshForRead).toHaveBeenCalledTimes(1);
    expect(provider.postAnalytics).not.toHaveBeenCalled();
    noWrites();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'Post analytics skipped for integration integration: token expired'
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
    provider.postAnalytics.mockResolvedValue(analytics);

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual(
      analytics
    );

    expect(refresh.refreshForRead).toHaveBeenCalledTimes(1);
    expect(provider.postAnalytics).toHaveBeenCalledWith(
      'channel',
      'fresh-token',
      'release',
      7
    );
    noWrites();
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
    // A valid token is never renewed by a read.
    provider.postAnalytics.mockResolvedValue(analytics);

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual(
      analytics
    );

    expect(provider.postAnalytics).toHaveBeenCalledWith(
      'channel',
      'stored-token',
      'release',
      7
    );
    expect(refresh.refreshForRead).not.toHaveBeenCalled();
    noWrites();
  });
});
