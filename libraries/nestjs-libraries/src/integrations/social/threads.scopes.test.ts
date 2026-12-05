import { ThreadsProvider } from '@gitroom/nestjs-libraries/integrations/social/threads.provider';

describe('Threads OAuth scopes', () => {
  const originalEnv = {
    FRONTEND_URL: process.env.FRONTEND_URL,
    THREADS_APP_ID: process.env.THREADS_APP_ID,
  };

  beforeEach(() => {
    process.env.FRONTEND_URL = 'https://postiz.example.test';
    process.env.THREADS_APP_ID = 'threads-app-id';
  });

  afterAll(() => {
    process.env.FRONTEND_URL = originalEnv.FRONTEND_URL;
    process.env.THREADS_APP_ID = originalEnv.THREADS_APP_ID;
  });

  it('requests read_replies alongside the existing publish/reply/insight scopes', () => {
    expect(new ThreadsProvider().scopes).toEqual([
      'threads_basic',
      'threads_content_publish',
      'threads_manage_replies',
      'threads_manage_insights',
      'threads_read_replies',
    ]);
  });

  it('puts threads_read_replies on the authorize URL', async () => {
    const { url } = await new ThreadsProvider().generateAuthUrl();
    const scope = new URL(url).searchParams.get('scope');
    expect(scope?.split(',')).toContain('threads_read_replies');
    expect(scope?.split(',')).toContain('threads_content_publish');
  });
});
