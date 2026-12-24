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
import { LATE_POST_MARK, latePostReason } from './late.post';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);
const video = JSON.stringify([{ path: 'https://x.test/uploads/a.mp4' }]);
const picture = JSON.stringify([{ path: 'https://x.test/uploads/a.jpg' }]);

describe('latePostReason', () => {
  afterEach(() => {
    delete process.env.POSTIZ_MAX_LATE_MINUTES;
    delete process.env.POSTIZ_MAX_LATE_VIDEO_MINUTES;
  });

  it('sends a post inside its limit and stops one past it', () => {
    expect(latePostReason({ publishDate: ago(60), image: picture }, NOW)).toBeUndefined();
    expect(latePostReason({ publishDate: ago(61).toISOString(), image: picture }, NOW)).toContain(LATE_POST_MARK);
  });

  it('gives videos the longer limit', () => {
    expect(latePostReason({ publishDate: ago(360), image: video }, NOW)).toBeUndefined();
    expect(latePostReason({ publishDate: ago(361), image: video }, NOW)).toContain('limit 360');
  });

  it('does not touch a repeat post, a post planned ahead or a bad date', () => {
    expect(latePostReason({ publishDate: ago(9999), intervalInDays: 7 }, NOW)).toBeUndefined();
    expect(latePostReason({ publishDate: ago(-9999), image: video }, NOW)).toBeUndefined();
    expect(latePostReason({ publishDate: 'nonsense' }, NOW)).toBeUndefined();
  });

  it('can be changed or switched off, and ignores a typo', () => {
    process.env.POSTIZ_MAX_LATE_MINUTES = '0';
    expect(latePostReason({ publishDate: ago(9999) }, NOW)).toBeUndefined();
    process.env.POSTIZ_MAX_LATE_MINUTES = '15';
    expect(latePostReason({ publishDate: ago(16) }, NOW)).toContain('limit 15');
    process.env.POSTIZ_MAX_LATE_MINUTES = 'off';
    expect(latePostReason({ publishDate: ago(61) }, NOW)).toContain('limit 60');
  });
});

describe('a late post at the publish step', () => {
  const activity = (releaseId: string | null) => {
    const manager = { getSocialIntegration: jest.fn(() => ({})) };
    const posts = { getPostById: jest.fn(async () => ({ releaseId, releaseURL: releaseId ? 'u' : null })) };
    const integrations = { decryptTokens: jest.fn() };
    return {
      integrations,
      run: () =>
        new PostActivity(posts as any, {} as any, manager as any, integrations as any, {} as any, {} as any, {} as any, {} as any).postSocialPending(
          { organizationId: 'org', providerIdentifier: 'threads' } as any,
          [{ id: 'p', publishDate: new Date(Date.now() - 2 * 3_600_000), image: '[]' } as any]
        ),
    };
  };

  it('fails as bad_body before any token or platform call', async () => {
    const { run, integrations } = activity(null);
    await expect(run()).rejects.toMatchObject({ type: 'bad_body', message: expect.stringContaining('Not sent: later than the limit') });
    expect(integrations.decryptTokens).not.toHaveBeenCalled();
  });

  it('leaves a post that is already on the platform alone', async () => {
    await expect(activity('123').run()).resolves.toMatchObject([{ id: 'p', releaseURL: 'u' }]);
  });
});
