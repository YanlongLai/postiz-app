// DappGo patch: the republish guard upstream removed in 951cb5e4. A save or a
// reschedule that would send an already published post again answers 400
// unless the caller passes the explicit `republish: true`.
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
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({}) },
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));
jest.mock('@gitroom/helpers/utils/sanitize.post.content', () => ({
  sanitizePostContent: (value: string) => value,
  postContentPlainText: (value: string) => value,
}));

import { BadRequestException } from '@nestjs/common';
import { PostsService } from './posts.service';

const published = {
  id: 'published-post',
  integrationId: 'channel',
  state: 'PUBLISHED',
  publishDate: new Date('2026-12-01T10:00:00Z'),
  integration: { providerIdentifier: 'threads' },
};
const queued = { ...published, id: 'queued-post', state: 'QUEUE' };

function setup(options: {
  byId?: Record<string, any>;
  publishedInGroup?: Record<string, any>;
}) {
  const repo = {
    getPostById: jest.fn(async (id: string) => options.byId?.[id] || null),
    getPublishedPostOfGroup: jest.fn(
      async (_org: string, group: string, integration: string) =>
        options.publishedInGroup?.[`${group}:${integration}`] || null
    ),
    countPostsOfOtherOrganizations: jest.fn(async () => 0),
    // an empty save ends createPost right after the write
    createOrUpdatePost: jest.fn(async () => ({ posts: [] as any[] })),
    changeDate: jest.fn(async () => ({ id: 'changed' })),
    changeState: jest.fn(async () => ({})),
  };
  const service = new PostsService(
    repo as any,
    { getSocialIntegration: () => ({}) } as any,
    null!,
    null!,
    null!,
    null!,
    null!,
    null!,
    { canAttach: async () => true } as any
  );
  // no Temporal in a unit test
  jest
    .spyOn(service, 'startWorkflow')
    .mockImplementation(async () => undefined as any);
  return { service, repo };
}

const body = (
  type: string,
  post: { id?: string; group?: string; integration?: string },
  extra: Record<string, unknown> = {}
) =>
  ({
    type,
    shortLink: false,
    date: '2026-12-08T10:00:00',
    tags: [],
    posts: [
      {
        integration: { id: post.integration || 'channel' },
        ...(post.group ? { group: post.group } : {}),
        value: [
          { content: 'hello', image: [], ...(post.id ? { id: post.id } : {}) },
        ],
        settings: { __type: 'threads' },
      },
    ],
    ...extra,
  } as any);

describe('POST /posts: reusing a published post', () => {
  it.each(['schedule', 'now'])(
    'refuses type %s with the id of a published post and writes nothing',
    async (type) => {
      const { service, repo } = setup({ byId: { [published.id]: published } });

      const save = service.createPost(
        'org',
        body(type, { id: published.id }),
        'API'
      );
      await expect(save).rejects.toBeInstanceOf(BadRequestException);
      await expect(save).rejects.toThrow(/already published on 2026-12-01 10:00 UTC/);
      await expect(save).rejects.toThrow(/republish: true/);
      expect(repo.getPostById).toHaveBeenCalledWith(published.id, 'org');
      expect(repo.createOrUpdatePost).not.toHaveBeenCalled();
    }
  );

  it('refuses a published comment id further down the thread', async () => {
    const { service, repo } = setup({ byId: { [published.id]: published } });
    const request = body('schedule', { id: 'new-root' });
    request.posts[0].value.push({
      content: 'reply',
      image: [],
      id: published.id,
    });

    await expect(
      service.createPost('org', request, 'API')
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.createOrUpdatePost).not.toHaveBeenCalled();
  });

  it('refuses a request that reuses only the group of a published post', async () => {
    const { service, repo } = setup({
      publishedInGroup: { 'group-1:channel': published },
    });

    await expect(
      service.createPost('org', body('schedule', { group: 'group-1' }), 'API')
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.getPublishedPostOfGroup).toHaveBeenCalledWith(
      'org',
      'group-1',
      'channel'
    );
    expect(repo.createOrUpdatePost).not.toHaveBeenCalled();
  });

  it('refuses the whole request before saving any channel', async () => {
    const { service, repo } = setup({ byId: { [published.id]: published } });
    const request = body('schedule', {});
    request.posts.push(body('schedule', { id: published.id }).posts[0]);

    await expect(
      service.createPost('org', request, 'API')
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.createOrUpdatePost).not.toHaveBeenCalled();
  });

  it.each([true])('republish: %s is the explicit opt-in', async (republish) => {
    const { service, repo } = setup({
      byId: { [published.id]: published },
      publishedInGroup: { 'group-1:channel': published },
    });

    await service.createPost(
      'org',
      body('schedule', { id: published.id, group: 'group-1' }, { republish }),
      'API'
    );
    expect(repo.createOrUpdatePost).toHaveBeenCalledTimes(1);
  });

  it.each(['true', 1, 'yes'])(
    'a non-boolean republish (%p) does not opt in',
    async (republish) => {
      const { service, repo } = setup({ byId: { [published.id]: published } });

      await expect(
        service.createPost(
          'org',
          body('schedule', { id: published.id }, { republish }),
          'API'
        )
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.createOrUpdatePost).not.toHaveBeenCalled();
    }
  );

  it.each(['update', 'draft'])(
    'type %s on a published post is not a republish and stays allowed',
    async (type) => {
      const { service, repo } = setup({ byId: { [published.id]: published } });

      await service.createPost('org', body(type, { id: published.id }), 'API');
      expect(repo.getPostById).not.toHaveBeenCalled();
      expect(repo.createOrUpdatePost).toHaveBeenCalledTimes(1);
    }
  );

  it('a queued post and a new post are saved as before', async () => {
    const { service, repo } = setup({ byId: { [queued.id]: queued } });

    await service.createPost(
      'org',
      body('schedule', { id: queued.id, group: 'group-2' }),
      'API'
    );
    await service.createPost('org', body('schedule', {}), 'API');
    expect(repo.createOrUpdatePost).toHaveBeenCalledTimes(2);
  });

  it('a published post of another channel in the same group does not block', async () => {
    // the editor adds a new channel to an opened post with that post's group
    const { service, repo } = setup({
      publishedInGroup: { 'group-1:channel': published },
    });

    await service.createPost(
      'org',
      body('schedule', { group: 'group-1', integration: 'other-channel' }),
      'WEB'
    );
    expect(repo.createOrUpdatePost).toHaveBeenCalledTimes(1);
  });
});

describe('PUT /posts/:id/date: rescheduling a published post', () => {
  it('refuses action schedule without republish and leaves the row alone', async () => {
    const { service, repo } = setup({ byId: { [published.id]: published } });

    const change = service.changeDate(
      'org',
      published.id,
      '2026-12-08T10:00:00',
      'schedule'
    );
    await expect(change).rejects.toBeInstanceOf(BadRequestException);
    await expect(change).rejects.toThrow(/use action 'update'/);
    expect(repo.changeDate).not.toHaveBeenCalled();
    expect(service.startWorkflow).not.toHaveBeenCalled();
  });

  it('reschedules on an explicit republish (the calendar sends it after its dialog)', async () => {
    const { service, repo } = setup({ byId: { [published.id]: published } });

    await service.changeDate(
      'org',
      published.id,
      '2026-12-08T10:00:00',
      'schedule',
      true
    );
    expect(repo.changeDate).toHaveBeenCalledWith(
      'org',
      published.id,
      '2026-12-08T10:00:00',
      false,
      'schedule'
    );
    expect(service.startWorkflow).toHaveBeenCalledTimes(1);
  });

  it("action 'update' only moves the date of a published post", async () => {
    const { service, repo } = setup({ byId: { [published.id]: published } });

    await service.changeDate(
      'org',
      published.id,
      '2026-12-08T10:00:00',
      'update'
    );
    expect(repo.changeDate).toHaveBeenCalledTimes(1);
    expect(service.startWorkflow).not.toHaveBeenCalled();
  });

  it('a queued post is rescheduled without the flag', async () => {
    const upcoming = { ...queued, publishDate: new Date(Date.now() + 3_600_000) };
    const { service, repo } = setup({ byId: { [queued.id]: upcoming } });

    await service.changeDate(
      'org',
      queued.id,
      new Date(Date.now() + 7_200_000).toISOString(),
      'schedule'
    );
    expect(repo.changeDate).toHaveBeenCalledTimes(1);
  });

  // upstream 5c2a1a8f restarts a queued post's workflow on any date change; a
  // post whose date has passed may be mid-publish (story frames, an AI video).
  it.each(['update', 'schedule'] as const)(
    "refuses action '%s' while a queued post may be publishing, and changes nothing",
    async (action) => {
      const { service, repo } = setup({ byId: { [queued.id]: queued } });

      await expect(
        service.changeDate(
          'org',
          queued.id,
          new Date(Date.now() + 7_200_000).toISOString(),
          action
        )
      ).rejects.toThrow('This post is being published');
      expect(repo.changeDate).not.toHaveBeenCalled();
    }
  );
});

describe('PUT /public/v1/posts/:id/status: queueing a published post', () => {
  it('refuses schedule without republish and changes nothing', async () => {
    const { service, repo } = setup({ byId: { [published.id]: published } });

    const change = service.changePostStatus('org', published.id, 'schedule');
    await expect(change).rejects.toBeInstanceOf(BadRequestException);
    await expect(change).rejects.toThrow(/already published on 2026-12-01 10:00 UTC/);
    await expect(change).rejects.toThrow(/republish: true/);
    expect(repo.changeState).not.toHaveBeenCalled();
    expect(repo.changeDate).not.toHaveBeenCalled();
    expect(service.startWorkflow).not.toHaveBeenCalled();
  });

  it('an explicit republish queues the post and drops the stored platform id', async () => {
    const { service, repo } = setup({ byId: { [published.id]: published } });

    await expect(
      service.changePostStatus('org', published.id, 'schedule', true)
    ).resolves.toEqual({ id: published.id, state: 'QUEUE' });
    // the write that clears releaseId/releaseURL, publish date moved to now
    expect(repo.changeDate).toHaveBeenCalledWith(
      'org',
      published.id,
      expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/),
      false,
      'schedule'
    );
    expect(repo.changeState).not.toHaveBeenCalled();
    expect(service.startWorkflow).toHaveBeenCalledTimes(1);
  });

  it('a published post can still be set back to a draft', async () => {
    const { service, repo } = setup({ byId: { [published.id]: published } });

    await service.changePostStatus('org', published.id, 'draft');
    expect(repo.changeState).toHaveBeenCalledWith(published.id, 'DRAFT');
    expect(repo.changeDate).not.toHaveBeenCalled();
  });

  it('a queued or draft post is scheduled without the flag, as before', async () => {
    const draft = { ...queued, id: 'draft-post', state: 'DRAFT' };
    const { service, repo } = setup({
      byId: { [queued.id]: queued, [draft.id]: draft },
    });

    await service.changePostStatus('org', queued.id, 'schedule');
    await service.changePostStatus('org', draft.id, 'schedule');
    expect(repo.changeState).toHaveBeenCalledTimes(2);
    expect(repo.changeDate).not.toHaveBeenCalled();
  });
});

describe('machine contract of the 400 (code + offending posts)', () => {
  const refusal = async (run: Promise<unknown>) => {
    const error: BadRequestException = await run.then(
      () => {
        throw new Error('expected a refusal');
      },
      (err) => err
    );
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.getStatus()).toBe(400);
    return error.getResponse() as any;
  };

  it('carries the stable code, the human message and the published post', async () => {
    const { service } = setup({ byId: { [published.id]: published } });

    const body400 = await refusal(
      service.createPost('org', body('schedule', { id: published.id }), 'API')
    );
    expect(body400).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      code: 'ALREADY_PUBLISHED',
      message: expect.stringMatching(/^This post was already published on /),
      published: [{ index: 0, postId: published.id, integration: 'channel' }],
    });
  });

  it('lists every published post of a multi-post request by index, and only those', async () => {
    const other = { ...published, id: 'published-by-group' };
    const { service, repo } = setup({
      byId: { [published.id]: published },
      publishedInGroup: { 'group-9:channel-c': other },
    });
    const request = body('schedule', { integration: 'channel-a' });
    request.posts.push(
      body('schedule', { id: published.id, integration: 'channel-b' }).posts[0],
      body('schedule', { group: 'group-9', integration: 'channel-c' }).posts[0],
      body('schedule', { integration: 'channel-d' }).posts[0]
    );

    const body400 = await refusal(service.createPost('org', request, 'API'));
    expect(body400.code).toBe('ALREADY_PUBLISHED');
    expect(body400.published).toEqual([
      { index: 1, postId: published.id, integration: 'channel-b' },
      {
        index: 2,
        postId: 'published-by-group',
        integration: 'channel-c',
        group: 'group-9',
      },
    ]);
    // nothing of the request was written, so the unlisted posts were not sent
    expect(repo.createOrUpdatePost).not.toHaveBeenCalled();
  });

  it.each([
    ['changeDate', (s: PostsService) => s.changeDate('org', published.id, '2026-12-08T10:00:00', 'schedule')],
    ['changePostStatus', (s: PostsService) => s.changePostStatus('org', published.id, 'schedule')],
  ])('%s answers with the same code and the post id', async (_name, run) => {
    const { service } = setup({ byId: { [published.id]: published } });

    const body400 = await refusal(run(service));
    expect(body400.code).toBe('ALREADY_PUBLISHED');
    expect(body400.published).toEqual([
      { index: 0, postId: published.id, integration: 'channel' },
    ]);
  });
});
