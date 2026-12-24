jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/posts/posts.service',
  () => ({ PostsService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service',
  () => ({ NotificationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service',
  () => ({ WebhooksService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service',
  () => ({ SubscriptionService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
import {
  BadBody,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { PostActivity } from './post.activity';

const blocked = () =>
  new BadBody('instagram', '{"code":4}', '{}', 'Instagram blocked your request', 400);

function setup(failure: Error = blocked()) {
  const provider = {
    editor: 'normal',
    finalizePost: jest.fn(async () => {
      throw failure;
    }),
    checkPostStatus: jest.fn(async (_t: string, data: any) => ({
      status: 'ready',
      pendingData: data,
    })),
    findRecentPublication: jest.fn(async (): Promise<any> => undefined),
  };
  const posts = {
    getPostById: jest.fn(async () => ({
      publishDate: new Date(),
      content: 'hello',
      settings: '{}',
      image: '[]',
      state: 'QUEUE',
    })),
    updatePost: jest.fn(),
    setPublishAttemptUncertain: jest.fn(),
  };
  const activity = new PostActivity(
    posts as any,
    {} as any,
    { getSocialIntegration: jest.fn(() => provider) } as any,
    { decryptTokens: jest.fn(async (i: unknown) => i) } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );
  const integration = {
    organizationId: 'org',
    providerIdentifier: 'instagram',
    token: 'token',
  } as any;
  const data = {
    postType: 'carousel',
    carouselId: 'c',
    containers: ['a', 'b'],
    __publicationPost: { id: 'p', state: 'QUEUE' },
  };
  return { provider, posts, activity, integration, data };
}

describe('a failed Instagram publish', () => {
  let now = Date.parse('2026-12-24T12:00:00Z');
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.useFakeTimers({ now });
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const advance = (ms: number) => {
    now += ms;
    jest.setSystemTime(now);
  };

  it('is confirmed by a later look-up, without a second publish', async () => {
    const { provider, posts, activity, integration, data } = setup();
    const first: any = await activity.finalizePost(integration, data);
    expect(first.status).toBe('pending');

    // too early: nothing is read
    const early: any = await activity.checkPostStatus(integration, first.pendingData);
    expect(early.status).toBe('pending');
    expect(provider.findRecentPublication).not.toHaveBeenCalled();

    advance(61_000);
    const second: any = await activity.checkPostStatus(integration, early.pendingData);
    expect(second.status).toBe('pending');

    provider.findRecentPublication.mockResolvedValue({ postId: '9', releaseURL: 'live' });
    advance(120_000);
    await expect(
      activity.checkPostStatus(integration, second.pendingData)
    ).resolves.toMatchObject({ status: 'completed', releaseURL: 'live' });
    expect(posts.updatePost).toHaveBeenCalledWith('p', '9', 'live');
    expect(provider.finalizePost).toHaveBeenCalledTimes(1);
  });

  it('is marked to check by hand after the last look-up', async () => {
    const { provider, activity, integration, data } = setup();
    let result: any = await activity.finalizePost(integration, data);
    for (let i = 0; i < 2; i += 1) {
      advance(200_000);
      result = await activity.checkPostStatus(integration, result.pendingData);
      expect(result.status).toBe('pending');
    }
    advance(200_000);
    await expect(
      activity.checkPostStatus(integration, result.pendingData)
    ).rejects.toMatchObject({
      type: 'bad_body',
      message: expect.stringContaining('check the account by hand'),
      details: [expect.objectContaining({ status: 400 })],
    });
    expect(provider.finalizePost).toHaveBeenCalledTimes(1);
  });

  it('keeps the usual path when nothing can have been published', async () => {
    const lost = setup(new TypeError('fetch failed'));
    await expect(
      lost.activity.finalizePost(lost.integration, lost.data)
    ).rejects.toThrow('fetch failed');

    const token = setup(new RefreshToken('instagram', '{}', '{}', 'expired'));
    await expect(
      token.activity.finalizePost(token.integration, token.data)
    ).rejects.toMatchObject({ type: 'refresh_token' });

    const container = setup();
    await expect(
      container.activity.finalizePost(container.integration, {
        ...container.data,
        carouselId: undefined,
      } as any)
    ).rejects.toMatchObject({ type: 'bad_body' });
  });
});
