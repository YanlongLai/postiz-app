// Post analytics is a read: a failed token refresh on this path must not flag
// the channel (the post workflow skips channels with refreshNeeded) or notify.
// PostsService and RefreshIntegrationService are real; the rest is mocked.
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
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
jest.mock('@gitroom/helpers/utils/timer', () => ({
  timer: jest.fn(async () => {}),
}));
jest.mock('nestjs-temporal-core', () => ({ TemporalService: class {} }));

import { PostsService } from './posts.service';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';

const HOUR = 60 * 60 * 1000;
const analytics = [
  { label: 'Views', percentageChange: 0, data: [{ total: '1', date: 'today' }] },
];

describe('post analytics token refresh', () => {
  let provider: { refreshToken: jest.Mock; postAnalytics: jest.Mock };
  let database: {
    createOrUpdateIntegration: jest.Mock;
    refreshNeeded: jest.Mock;
    informAboutRefreshError: jest.Mock;
    disconnectChannel: jest.Mock;
  };
  let service: PostsService;
  let tokenExpiration: Date;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    tokenExpiration = new Date(Date.now() - HOUR);
    provider = { refreshToken: jest.fn(), postAnalytics: jest.fn() };
    database = {
      createOrUpdateIntegration: jest.fn(async () => ({})),
      refreshNeeded: jest.fn(async () => ({})),
      informAboutRefreshError: jest.fn(async () => {}),
      disconnectChannel: jest.fn(async () => {}),
    };
    const manager = { getSocialIntegration: () => provider };
    const posts = {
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
          token: 'old-token',
          refreshToken: 'old-refresh',
          tokenExpiration,
        },
      })),
    };
    service = new PostsService(
      posts as any,
      manager as any,
      database as any,
      null!,
      null!,
      null!,
      null!,
      new RefreshIntegrationService(manager as any, database as any, {} as any)
    );
  });

  afterEach(() => jest.restoreAllMocks());

  const untouched = () => {
    expect(database.refreshNeeded).not.toHaveBeenCalled();
    expect(database.informAboutRefreshError).not.toHaveBeenCalled();
    expect(database.disconnectChannel).not.toHaveBeenCalled();
    expect(database.createOrUpdateIntegration).not.toHaveBeenCalled();
  };

  it('returns no data and leaves the channel untouched when an expired token cannot be refreshed', async () => {
    provider.refreshToken.mockRejectedValue(new Error('503 from provider'));

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual([]);

    expect(provider.refreshToken).toHaveBeenCalledTimes(1);
    expect(provider.postAnalytics).not.toHaveBeenCalled();
    untouched();
  });

  it('leaves the channel untouched when the retry after a 401 cannot refresh', async () => {
    tokenExpiration = new Date(Date.now() + HOUR);
    provider.postAnalytics.mockRejectedValue(
      new RefreshToken('youtube', '{}', '{}')
    );
    provider.refreshToken.mockRejectedValue(new Error('ETIMEDOUT'));

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual([]);

    expect(provider.postAnalytics).toHaveBeenCalledTimes(1);
    expect(provider.refreshToken).toHaveBeenCalledTimes(1);
    untouched();
  });

  it('stores a refreshed token and loads analytics with it', async () => {
    provider.refreshToken.mockResolvedValue({
      accessToken: 'new-token',
      refreshToken: 'new-refresh',
      expiresIn: 3600,
    });
    provider.postAnalytics.mockResolvedValue(analytics);

    expect(await service.checkPostAnalytics('org', 'post', 7)).toEqual(
      analytics
    );

    expect(database.createOrUpdateIntegration).toHaveBeenCalledTimes(1);
    expect(database.createOrUpdateIntegration.mock.calls[0].slice(8)).toEqual([
      'new-token',
      'new-refresh',
      3600,
    ]);
    expect(provider.postAnalytics).toHaveBeenCalledWith(
      'channel',
      'new-token',
      'release',
      7
    );
    expect(database.refreshNeeded).not.toHaveBeenCalled();
    expect(database.disconnectChannel).not.toHaveBeenCalled();
  });
});
