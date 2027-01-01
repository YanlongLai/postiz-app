// DappGo port to v2.26.1: upstream's in-activity retry after a token refresh
// (refreshAndRepeat) combined with the fork's check-before-resend (#16) and
// persisted-receipt guard (#15). One rule is asserted from every side: a post
// the platform accepted is never created a second time.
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
import { PostActivity } from './post.activity';
import { RefreshToken } from '@gitroom/nestjs-libraries/integrations/social.abstract';

const rejected = () => new RefreshToken('fake', '{}', '{}', 'token rejected');

function setup(options: {
  lookup?: 'found' | 'empty' | 'fails' | 'none';
  refreshRepeat?: boolean;
  persisted?: { releaseId?: string; releaseURL?: string; state?: string };
  settings?: Record<string, unknown>;
  refreshWorks?: boolean;
  identifier?: string;
}) {
  const {
    lookup = 'none',
    refreshRepeat = true,
    persisted = {},
    settings = {},
    refreshWorks = true,
    identifier = 'fake',
  } = options;
  const row = {
    id: 'post',
    content: '<p>Hello world</p>',
    image: '[]',
    state: 'QUEUE',
    intervalInDays: null as number | null,
    settings: JSON.stringify(settings),
    releaseId: null as string | null,
    releaseURL: null as string | null,
    ...persisted,
  };
  const integration = {
    id: 'channel',
    organizationId: 'org',
    internalId: 'account',
    token: 'old-token',
    refreshToken: 'old-refresh',
    providerIdentifier: identifier,
  } as any;
  const service = {
    getPostById: jest.fn(async () => ({ ...row })),
    setPublishAttemptUncertain: jest.fn(
      async (_id: string, _org: string, at?: string) => {
        const current = JSON.parse(row.settings);
        if (at) {
          current.publishAttemptUncertainAt =
            current.publishAttemptUncertainAt || at;
        } else {
          delete current.publishAttemptUncertainAt;
        }
        row.settings = JSON.stringify(current);
      }
    ),
    updateResolvedRelease: jest.fn(async () => {}),
    updatePost: jest.fn(async (_id: string, postId: string, url: string) => {
      Object.assign(row, {
        releaseId: postId,
        releaseURL: url,
        state: 'PUBLISHED',
      });
    }),
    getStoryFrameReceipts: jest.fn(async () => ({ receipts: [] })),
    recordStoryFrameReceipt: jest.fn(),
  };
  const finalize = jest.fn();
  const findRecentPublication = jest.fn(async (..._args: any[]) => {
    if (lookup === 'fails') throw new Error('listing unavailable');
    return lookup === 'found'
      ? {
          id: 'post',
          postId: 'platform-id',
          releaseURL: 'https://example.test/platform-id',
          status: 'completed',
        }
      : undefined;
  });
  const provider: any = {
    identifier,
    editor: 'normal',
    refreshRepeat,
    finalizePost: finalize,
    finalizePostWithReceipts: finalize,
    ...(lookup === 'none' ? {} : { findRecentPublication }),
  };
  const refresh = jest.fn(async () =>
    refreshWorks
      ? { accessToken: 'new-token', refreshToken: 'new-refresh' }
      : false
  );
  const activity = new PostActivity(
    service as any,
    null!,
    { getSocialIntegration: () => provider } as any,
    {
      getIntegrationById: async () => integration,
      decryptTokens: async (value: any) => value,
    } as any,
    { refresh } as any,
    null!,
    null!,
    { getSubscription: async () => ({}) } as any
  );
  const pending = {
    __publicationPost: {
      id: 'post',
      intervalInDays: null as number | null,
      state: 'QUEUE',
      releaseId: null as string | null,
      releaseURL: null as string | null,
    },
  };
  const marker = () => JSON.parse(row.settings).publishAttemptUncertainAt;
  return {
    activity,
    integration,
    service,
    finalize,
    findRecentPublication,
    refresh,
    pending,
    marker,
    row,
  };
}

const completed = { status: 'completed', postId: 'new-id', releaseURL: 'u' };

describe('no double send after a token refresh (refreshAndRepeat + reconcile)', () => {
  it.each(['finalizePost', 'finalizePostWithReceipts'])(
    '%s: the repeat finds the accepted create on the platform and does not send again',
    async (method) => {
      const t = setup({ lookup: 'found' });
      // The create went through, a later call of the finalizer was rejected.
      t.finalize.mockRejectedValueOnce(rejected());

      const result = await (t.activity as any)[method](
        t.integration,
        t.pending,
        'post',
        'publication'
      );

      expect(result).toMatchObject({
        status: 'completed',
        postId: 'platform-id',
      });
      expect(t.refresh).toHaveBeenCalledTimes(1);
      expect(t.findRecentPublication).toHaveBeenCalledTimes(1);
      // the lookup runs with the refreshed token
      expect(t.findRecentPublication.mock.calls[0][1]).toBe('new-token');
      expect(t.finalize).toHaveBeenCalledTimes(1);
      expect(t.service.updatePost).toHaveBeenCalledWith(
        'post',
        'platform-id',
        'https://example.test/platform-id'
      );
      expect(t.marker()).toBeUndefined();
    }
  );

  it('sends exactly once more, with the new token, when the platform has no such post', async () => {
    const t = setup({ lookup: 'empty' });
    t.finalize
      .mockRejectedValueOnce(rejected())
      .mockResolvedValueOnce(completed);

    await expect(
      t.activity.finalizePost(t.integration, t.pending)
    ).resolves.toMatchObject({ status: 'completed', postId: 'new-id' });

    expect(t.findRecentPublication).toHaveBeenCalledTimes(1);
    expect(t.finalize).toHaveBeenCalledTimes(2);
    expect(t.finalize.mock.calls[0][0]).toBe('old-token');
    expect(t.finalize.mock.calls[1][0]).toBe('new-token');
    expect(t.marker()).toBeUndefined();
  });

  it('never sends when the platform lookup fails: retryable, marker kept', async () => {
    const t = setup({ lookup: 'fails' });
    t.finalize.mockRejectedValueOnce(rejected());

    await expect(
      t.activity.finalizePost(t.integration, t.pending)
    ).rejects.toMatchObject({
      type: 'publication_lookup',
      nonRetryable: false,
    });

    expect(t.finalize).toHaveBeenCalledTimes(1);
    expect(t.marker()).toBeDefined();
  });

  it('a second token rejection after the refresh is not repeated again', async () => {
    const t = setup({ lookup: 'empty' });
    t.finalize.mockRejectedValue(rejected());

    await expect(
      t.activity.finalizePost(t.integration, t.pending)
    ).rejects.toBeInstanceOf(RefreshToken);

    expect(t.refresh).toHaveBeenCalledTimes(1);
    expect(t.finalize).toHaveBeenCalledTimes(2);
  });

  it('a persisted platform id stops the finalizer before any provider call', async () => {
    const t = setup({
      lookup: 'empty',
      persisted: { releaseId: 'already-there', releaseURL: 'https://x/1' },
    });

    await expect(
      t.activity.finalizePost(t.integration, t.pending)
    ).resolves.toMatchObject({ status: 'completed', postId: 'already-there' });

    expect(t.finalize).not.toHaveBeenCalled();
    expect(t.refresh).not.toHaveBeenCalled();
  });

  it('does not repeat when the token cannot be refreshed', async () => {
    const t = setup({ lookup: 'empty', refreshWorks: false });
    t.finalize.mockRejectedValueOnce(rejected());

    await expect(
      t.activity.finalizePost(t.integration, t.pending)
    ).rejects.toBeInstanceOf(RefreshToken);

    expect(t.finalize).toHaveBeenCalledTimes(1);
    expect(t.marker()).toBeUndefined();
  });

  it('providers without refreshRepeat keep leaving the retry to the workflow', async () => {
    const t = setup({ lookup: 'empty', refreshRepeat: false });
    t.finalize.mockRejectedValueOnce(rejected());

    await expect(
      t.activity.finalizePost(t.integration, t.pending)
    ).rejects.toBeInstanceOf(RefreshToken);

    expect(t.refresh).not.toHaveBeenCalled();
    expect(t.finalize).toHaveBeenCalledTimes(1);
  });

  it('a provider that cannot list its posts keeps the upstream repeat (documented gap)', async () => {
    // LinkedIn personal profiles: refreshRepeat without findRecentPublication.
    // Upstream's rule (a rejected token means nothing was created) is the
    // only protection there.
    const t = setup({ lookup: 'none' });
    t.finalize
      .mockRejectedValueOnce(rejected())
      .mockResolvedValueOnce(completed);

    await expect(
      t.activity.finalizePost(t.integration, t.pending)
    ).resolves.toMatchObject({ postId: 'new-id' });

    expect(t.finalize).toHaveBeenCalledTimes(2);
    expect(t.service.setPublishAttemptUncertain).not.toHaveBeenCalled();
  });

  it('stories are not marked: their container/receipt recovery stays in charge', async () => {
    const t = setup({ lookup: 'empty', settings: { post_type: 'story' } });
    t.finalize
      .mockRejectedValueOnce(rejected())
      .mockResolvedValueOnce(completed);

    await t.activity.finalizePost(t.integration, t.pending);

    expect(t.findRecentPublication).not.toHaveBeenCalled();
    expect(t.marker()).toBeUndefined();
  });
});

describe('a re-queued published post reaches the activity (second line behind the API guard)', () => {
  // The API refuses these requests again (republish-guard.spec.ts). Paths that
  // still re-queue a published row without clearing its releaseId - an
  // explicit republish aside - end here: the persisted-receipt guard of the
  // activity answers with the stored platform id instead of sending.
  it.each(['postSocial', 'postSocialPending'])(
    '%s: a re-queued row that still carries its platform id is not sent again',
    async (method) => {
      const post = jest.fn();
      const getSocialIntegration = jest.fn(() => ({ post, postPending: post }));
      const row = {
        id: 'post',
        state: 'QUEUE',
        intervalInDays: null as number | null,
        settings: '{}',
        releaseId: 'published-id',
        releaseURL: 'https://example.test/published-id',
      };
      const activity = new PostActivity(
        { getPostById: jest.fn(async () => ({ ...row })) } as any,
        null!,
        { getSocialIntegration } as any,
        { decryptTokens: async (value: any) => value } as any,
        null!,
        null!,
        null!,
        null!
      );

      const result = await (activity as any)[method](
        { organizationId: 'org', providerIdentifier: 'fake' },
        [{ ...row }]
      );

      expect(result).toEqual([
        {
          id: 'post',
          postId: 'published-id',
          releaseURL: 'https://example.test/published-id',
          status: 'success',
        },
      ]);
      expect(getSocialIntegration).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    }
  );

  it('NOT guarded here: a row whose platform id was cleared publishes again', async () => {
    // An explicit republish (changeDate action=schedule with republish, or a
    // group reuse with republish) clears the id or creates new rows on
    // purpose. To the activity that is a new post; only the API guard and the
    // callers' dedupe ledger stand in front of it.
    const row = {
      id: 'post',
      state: 'QUEUE',
      intervalInDays: null as number | null,
      settings: '{}',
      releaseId: null as string | null,
      releaseURL: null as string | null,
    };
    const activity = new PostActivity(
      { getPostById: jest.fn(async () => ({ ...row })) } as any,
      null!,
      { getSocialIntegration: jest.fn(() => ({})) } as any,
      { decryptTokens: async (value: any) => value } as any,
      null!,
      null!,
      null!,
      null!
    );

    await expect(
      (activity as any).confirmedPublication(
        { organizationId: 'org', providerIdentifier: 'fake' },
        [row]
      )
    ).resolves.toBeUndefined();
  });
});
