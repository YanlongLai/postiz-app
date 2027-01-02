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
jest.mock('@gitroom/helpers/utils/timer', () => ({
  timer: jest.fn(async () => {}),
}));
import {
  INSTAGRAM_MEDIA_RETRY_DELAYS_MS,
  INSTAGRAM_TRANSIENT_MEDIA_ERRORS,
  PostActivity,
  isInstagramTransientMediaError,
  isMetaTransientError,
  metaGraphErrorIsTransient,
  metaRetryUnsafe,
} from './post.activity';
import { timer } from '@gitroom/helpers/utils/timer';
import { announceStop } from '@gitroom/orchestrator/stopping';
import { InstagramProvider } from '@gitroom/nestjs-libraries/integrations/social/instagram.provider';
import { InstagramStandaloneProvider } from '@gitroom/nestjs-libraries/integrations/social/instagram.standalone.provider';
import { FacebookProvider } from '@gitroom/nestjs-libraries/integrations/social/facebook.provider';
import {
  BadBody,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';

// 2026-12-09: Instagram "please try again" media failures used to end a post
// in ERROR at once (7 DappGo EN posts in ~5 weeks). They now get at most two
// retries, 3 minutes apart, each after checking the post is not already live.

const SESSION_ERROR =
  'You session has been invalidated, this can usually happen from frequent posting, please re-authenticate, and wait 1-2 days before posting again';
const failure = (message: string) =>
  new BadBody('instagram', '{"error":{}}', '{}', message);
const published = [
  {
    id: 'post',
    postId: '',
    releaseURL: '',
    status: 'pending',
    pendingData: { containers: ['c1', 'c2', 'c3', 'c4'] },
  },
];

function setup(Provider: any = InstagramProvider) {
  const provider = new Provider();
  const integration = {
    id: 'channel',
    organizationId: 'org',
    internalId: 'account',
    profile: 'example',
    token: 'test-token',
    providerIdentifier: provider.identifier,
  } as any;
  const row = {
    id: 'post',
    content: '<p>Hello world</p>',
    image: '[]',
    state: 'QUEUE',
    settings: '{}',
    releaseId: null,
    releaseURL: null,
  } as any;
  const service = {
    getPostById: jest.fn(async () => ({ ...row })),
    updateTags: jest.fn(async () => [{ ...row }]),
    updateMedia: jest.fn(async (_id: string, media: any) => media),
    setPublishAttemptUncertain: jest.fn(async () => undefined),
    updatePost: jest.fn(async () => undefined),
    getStoryFrameReceipts: jest.fn(async () => ({ receipts: [] })),
  };
  const activity = new PostActivity(
    service as any,
    null!,
    { getSocialIntegration: () => provider } as any,
    {
      getIntegrationById: async () => integration,
      decryptTokens: async (value: any) => value,
    } as any,
    null!,
    null!,
    null!,
    { getSubscription: async () => ({}) } as any
  );
  const publish = jest.fn();
  provider.postPending = publish;
  provider.post = publish;
  const lookup = jest
    .spyOn(provider, 'findRecentPublication')
    .mockResolvedValue(undefined);
  const run = () => activity.postSocialPending(integration, [{ ...row }]);
  const runBlocking = () => activity.postSocial(integration, [{ ...row }]);
  return { provider, integration, service, publish, lookup, run, runBlocking, activity };
}

beforeEach(() => {
  (timer as jest.Mock).mockClear();
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('Instagram transient media retry', () => {
  it.each(INSTAGRAM_TRANSIENT_MEDIA_ERRORS)(
    '"%s" is retried after 3 minutes once nothing is live',
    async (message) => {
      const { publish, lookup, run } = setup();
      publish
        .mockRejectedValueOnce(failure(message))
        .mockResolvedValueOnce(published);
      await expect(run()).resolves.toEqual([
        expect.objectContaining({ id: 'post', status: 'pending' }),
      ]);
      expect(publish).toHaveBeenCalledTimes(2);
      expect(timer).toHaveBeenCalledTimes(1);
      expect(timer).toHaveBeenCalledWith(3 * 60 * 1000);
      expect(lookup).toHaveBeenCalledTimes(1);
    }
  );

  it('retries at most twice, then fails with the original error', async () => {
    const { publish, lookup, run } = setup();
    const last = failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[0]);
    publish
      .mockRejectedValueOnce(failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[1]))
      .mockRejectedValueOnce(failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[2]))
      .mockRejectedValueOnce(last)
      .mockResolvedValueOnce(published);
    await expect(run()).rejects.toBe(last);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(timer).toHaveBeenCalledTimes(INSTAGRAM_MEDIA_RETRY_DELAYS_MS.length);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('a session error is never retried', async () => {
    const { publish, lookup, run } = setup();
    // handleErrors maps it to refresh-token, so production throws RefreshToken.
    const session = new RefreshToken('instagram', '{}', '{}', SESSION_ERROR);
    publish.mockRejectedValueOnce(session).mockResolvedValueOnce(published);
    await expect(run()).rejects.toBe(session);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(timer).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    'Instagram blocked your request',
    'Something is wrong with your connected user, please re-authenticate',
    'Media builder expired, please try again',
  ])('"%s" is not retried', async (message) => {
    const { publish, run } = setup();
    publish.mockRejectedValueOnce(failure(message));
    await expect(run()).rejects.toThrow(message);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(timer).not.toHaveBeenCalled();
  });

  it('a post that is already live is recorded, never created again', async () => {
    const { publish, lookup, service, run } = setup();
    const live = {
      id: 'post',
      postId: 'live-media',
      releaseURL: 'https://instagram.test/p/live',
      status: 'success',
    };
    publish.mockRejectedValueOnce(failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[0]));
    lookup.mockResolvedValueOnce(live as any);
    await expect(run()).resolves.toEqual([live]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(service.updatePost).toHaveBeenCalledWith(
      'post',
      'live-media',
      'https://instagram.test/p/live'
    );
  });

  it('a failed check ends the retries with the original error', async () => {
    const { publish, lookup, run } = setup();
    const original = failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[1]);
    publish.mockRejectedValueOnce(original).mockResolvedValueOnce(published);
    lookup.mockRejectedValueOnce(new Error('graph read failed'));
    await expect(run()).rejects.toBe(original);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('the standalone Instagram channel gets the same retry', async () => {
    const { publish, run } = setup(InstagramStandaloneProvider);
    publish
      .mockRejectedValueOnce(failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[2]))
      .mockResolvedValueOnce(published);
    await expect(run()).resolves.toEqual([
      expect.objectContaining({ id: 'post', status: 'pending' }),
    ]);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("Instagram's messages alone do not make a Facebook error transient", async () => {
    const { publish, run } = setup(FacebookProvider);
    const error = failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[0]);
    publish.mockRejectedValueOnce(error);
    await expect(run()).rejects.toBe(error);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(isInstagramTransientMediaError('facebook', error)).toBe(false);
  });

  it('the provider maps the three Graph error codes to exactly these messages', () => {
    const provider = new InstagramProvider();
    const mapped = ['2207032', '2207052', '2207003'].map(
      (code) =>
        provider.handleErrors(`{"error":{"error_subcode":${code}}}`, 400)?.value
    );
    expect(mapped.sort()).toEqual([...INSTAGRAM_TRANSIENT_MEDIA_ERRORS].sort());
  });
});

describe('Instagram transient media retry limits', () => {
  it('the blocking post() of old workflow versions is never retried', async () => {
    const { publish, lookup, runBlocking } = setup();
    const error = failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[0]);
    publish.mockRejectedValueOnce(error).mockResolvedValueOnce(published);
    await expect(runBlocking()).rejects.toBe(error);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(timer).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('a retry that would end past the time budget is skipped', async () => {
    const { publish, run } = setup();
    let now = Date.parse('2026-12-09T00:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const second = failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[1]);
    publish
      .mockImplementationOnce(async () => {
        now += 60 * 1000; // first create took a minute
        throw failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[0]);
      })
      .mockImplementationOnce(async () => {
        now += 3 * 60 * 1000 + 60 * 1000; // the wait plus another slow create
        throw second;
      })
      .mockResolvedValueOnce(published);
    // 1 min + 3 min wait fits 6.5 min; 5 min + another 3 min wait does not.
    await expect(run()).rejects.toBe(second);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(timer).toHaveBeenCalledTimes(1);
  });

  it('tags and media are resolved once across retries', async () => {
    const { publish, service, run } = setup();
    publish
      .mockRejectedValueOnce(failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[0]))
      .mockRejectedValueOnce(failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[1]))
      .mockResolvedValueOnce(published);
    await run();
    expect(publish).toHaveBeenCalledTimes(3);
    expect(service.updateTags).toHaveBeenCalledTimes(1);
    expect(service.updateMedia).toHaveBeenCalledTimes(1);
  });
});

// 2026-12-13: four Facebook/Instagram legs failed on Graph errors that Meta
// itself marks temporary (FB code 2 is_transient on "upload images slides",
// IG code 1 "unknown error"). Same bounded retry, matched on the Graph fields.
const FB_CODE_2 =
  '{"error":{"message":"An unexpected error has occurred. Please retry your request later.","type":"OAuthException","is_transient":true,"code":2,"fbtrace_id":"x"}}';
const IG_CODE_1 =
  '{"error":{"message":"An unknown error has occurred.","type":"OAuthException","code":1,"fbtrace_id":"x"}}';
const graphFailure = (identifier: string, json: string) =>
  new BadBody(identifier, json, '{}', 'Unknown Error');

describe('Meta transient Graph errors (Facebook and Instagram)', () => {
  it('Facebook code 2 with is_transient is retried after 3 minutes once nothing is live', async () => {
    const { publish, lookup, run } = setup(FacebookProvider);
    publish
      .mockRejectedValueOnce(graphFailure('facebook', FB_CODE_2))
      .mockResolvedValueOnce(published);
    await expect(run()).resolves.toEqual([
      expect.objectContaining({ id: 'post', status: 'pending' }),
    ]);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(timer).toHaveBeenCalledWith(INSTAGRAM_MEDIA_RETRY_DELAYS_MS[0]);
  });

  it('Instagram code 1 "unknown error" is retried', async () => {
    const { publish, run } = setup(InstagramProvider);
    publish
      .mockRejectedValueOnce(graphFailure('instagram', IG_CODE_1))
      .mockResolvedValueOnce(published);
    await expect(run()).resolves.toEqual([
      expect.objectContaining({ id: 'post', status: 'pending' }),
    ]);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('retries at most twice, then fails with the original error', async () => {
    const { publish, run } = setup(FacebookProvider);
    const error = graphFailure('facebook', FB_CODE_2);
    publish.mockRejectedValue(error);
    await expect(run()).rejects.toBe(error);
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it('a Facebook post that is already live is recorded, never created again', async () => {
    const { publish, lookup, service, run } = setup(FacebookProvider);
    publish.mockRejectedValueOnce(graphFailure('facebook', FB_CODE_2));
    lookup.mockResolvedValueOnce({
      id: 'post',
      postId: 'page_123',
      releaseURL: 'https://www.facebook.com/page_123',
      status: 'success',
    } as any);
    await expect(run()).resolves.toEqual([
      expect.objectContaining({ postId: 'page_123' }),
    ]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(service.updatePost).toHaveBeenCalledWith(
      'post',
      'page_123',
      'https://www.facebook.com/page_123'
    );
  });

  it('a failed check ends the retries with the original error', async () => {
    const { publish, lookup, run } = setup(FacebookProvider);
    const error = graphFailure('facebook', FB_CODE_2);
    publish.mockRejectedValueOnce(error);
    lookup.mockRejectedValueOnce(new Error('lookup failed'));
    await expect(run()).rejects.toBe(error);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('other Graph errors are not retried', async () => {
    for (const json of [
      '{"error":{"message":"Invalid parameter","type":"OAuthException","code":100}}',
      '{"error":{"message":"Error validating access token","type":"OAuthException","code":190}}',
      '{"error":{"message":"(#4) Application request limit reached","code":4,"is_transient":false}}',
      '{"error":{"message":"x","code":12}}',
      '{}',
      'not json',
    ]) {
      const { publish, run } = setup(FacebookProvider);
      const error = graphFailure('facebook', json);
      publish.mockRejectedValueOnce(error);
      await expect(run()).rejects.toBe(error);
      expect(publish).toHaveBeenCalledTimes(1);
    }
  });

  it('the blocking post() of old workflow versions is never retried', async () => {
    const { publish, runBlocking } = setup(FacebookProvider);
    const error = graphFailure('facebook', FB_CODE_2);
    publish.mockRejectedValueOnce(error);
    await expect(runBlocking()).rejects.toBe(error);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('only Facebook and Instagram channels, only bad_body failures', () => {
    expect(isMetaTransientError('facebook', graphFailure('facebook', FB_CODE_2))).toBe(true);
    expect(isMetaTransientError('instagram-standalone', graphFailure('x', IG_CODE_1))).toBe(true);
    for (const provider of ['linkedin', 'linkedin-page', 'threads', 'youtube', 'tiktok', 'x']) {
      expect(isMetaTransientError(provider, graphFailure(provider, FB_CODE_2))).toBe(false);
    }
    expect(
      isMetaTransientError('facebook', new RefreshToken('facebook', FB_CODE_2, '{}'))
    ).toBe(false);
  });

  it('reads the fields from a truncated body', () => {
    expect(metaGraphErrorIsTransient(FB_CODE_2.slice(0, 140))).toBe(true);
    expect(metaGraphErrorIsTransient('{"error":{"message":"m","code":2,"fbtrace')).toBe(true);
    expect(metaGraphErrorIsTransient('{"error":{"message":"m","code":21')).toBe(false);
    expect(metaGraphErrorIsTransient('{"error":{"message":"m","code":100,"fbt')).toBe(false);
  });

  it('a Facebook video is never retried (published at once, a lookup may miss it)', async () => {
    expect(metaRetryUnsafe('facebook', [{ media: [{ path: 'https://cdn.example/v.MP4' }] }])).toBe(true);
    expect(metaRetryUnsafe('facebook', [{ media: [{ path: 'https://cdn.example/a.jpg' }] }])).toBe(false);
    expect(metaRetryUnsafe('instagram', [{ media: [{ path: 'https://cdn.example/v.mp4' }] }])).toBe(false);

    const { activity, integration, lookup } = setup(FacebookProvider);
    const error = graphFailure('facebook', FB_CODE_2);
    const send = jest.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(published);
    await expect(
      (activity as any).withInstagramMediaRetry(
        integration,
        [{ id: 'post', message: 'Video', settings: {}, media: [{ path: 'https://cdn.example/v.mp4' }] }],
        true,
        send
      )
    ).rejects.toBe(error);
    expect(send).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();

    // the same failure on a photo post is retried
    const photo = jest.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(published);
    await expect(
      (activity as any).withInstagramMediaRetry(
        integration,
        [{ id: 'post', message: 'Photo', settings: {}, media: [{ path: 'https://cdn.example/a.jpg' }] }],
        true,
        photo
      )
    ).resolves.toEqual(published);
    expect(photo).toHaveBeenCalledTimes(2);
  });

  it('end to end: the real Facebook lookup finds the post Meta created, so it is never sent again', async () => {
    const { provider, publish, lookup, service, run } = setup(FacebookProvider);
    lookup.mockRestore();
    const graph = jest.spyOn(provider as any, 'fetch').mockImplementation(async () => ({
      json: async () => ({
        data: [
          {
            id: 'page_777',
            message: 'Hello world',
            created_time: new Date().toISOString(),
            permalink_url: 'https://www.facebook.com/page_777',
          },
        ],
      }),
    }) as any);
    publish.mockRejectedValueOnce(graphFailure('facebook', FB_CODE_2));
    await expect(run()).resolves.toEqual([
      expect.objectContaining({ postId: 'page_777' }),
    ]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(String(graph.mock.calls[0][0])).toContain('/published_posts');
    expect(service.updatePost).toHaveBeenCalledWith(
      'post',
      'page_777',
      'https://www.facebook.com/page_777'
    );
  });
});

// Last in the file: a process that was told to stop stays that way.
describe('an update during the wait', () => {
  it('ends the wait, tries once more and then gives up with the real error', async () => {
    (timer as jest.Mock).mockImplementation(() => new Promise(() => {}));
    const { publish, run } = setup();
    const error = failure(INSTAGRAM_TRANSIENT_MEDIA_ERRORS[0]);
    publish.mockRejectedValue(error);
    const result = expect(run()).rejects.toBe(error);
    setTimeout(announceStop, 50);
    await result;
    expect(publish).toHaveBeenCalledTimes(2);
  });
});
