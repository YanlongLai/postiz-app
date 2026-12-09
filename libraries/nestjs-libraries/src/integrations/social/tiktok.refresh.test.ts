// TikTok revokes the refresh token it receives as soon as it issues a new
// one. Once the token exchange has succeeded, refreshToken() must hand the new
// pair back to its caller (which stores it), even if the profile lookup that
// follows fails; otherwise the channel is left holding a revoked token.
import { TiktokProvider } from './tiktok.provider';
import { TiktokBusinessProvider } from './tiktok.business.provider';

const response = (body: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response);

describe('TikTok token refresh keeps the new tokens', () => {
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };
  let error: jest.SpyInstance;

  beforeEach(() => {
    process.env.TIKTOK_CLIENT_ID = 'test-client';
    process.env.TIKTOK_CLIENT_SECRET = 'test-secret';
    process.env.TIKTOK_BUSINESS_CLIENT_ID = 'test-business-client';
    process.env.TIKTOK_BUSINESS_CLIENT_SECRET = 'test-business-secret';
    error = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    global.fetch = originalFetch;
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  describe('TiktokProvider', () => {
    const tokenResponse = {
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      open_id: 'open-id-1',
      expires_in: 86400,
      refresh_expires_in: 31536000,
    };

    it('returns the new refresh token with the profile when both calls succeed', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(response(tokenResponse))
        .mockResolvedValueOnce(
          response({
            data: {
              user: {
                avatar_url: 'https://avatar.example.test/a.jpg',
                display_name: 'DappGo',
                open_id: 'open-id-1',
                username: 'dappgo01',
              },
            },
          })
        ) as any;

      const result = await new TiktokProvider().refreshToken('old-refresh');

      expect(result).toMatchObject({
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        id: 'openid1',
        name: 'DappGo',
        username: 'dappgo01',
      });
      const body = new URLSearchParams(
        (global.fetch as jest.Mock).mock.calls[0][1].body
      );
      expect(body.get('refresh_token')).toBe('old-refresh');
      expect(body.get('grant_type')).toBe('refresh_token');
    });

    it.each([
      ['rejects', () => Promise.reject(new Error('socket hang up'))],
      ['returns an error body', () => Promise.resolve(response({ error: { code: 'internal_error' } }, 500))],
    ])('keeps the new tokens when the profile lookup %s', async (_name, lookup) => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(response(tokenResponse))
        .mockImplementationOnce(lookup) as any;

      const result = await new TiktokProvider().refreshToken('old-refresh');

      expect(result).toMatchObject({
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        id: 'openid1',
      });
      expect(result.expiresIn).toBeGreaterThan(0);
      expect(error).toHaveBeenCalled();
    });

    it('throws, without calling the profile endpoint, when TikTok rejects the refresh token', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce(
        response({
          error: 'invalid_grant',
          error_description: 'Refresh token is invalid or expired.',
        })
      ) as any;

      await expect(
        new TiktokProvider().refreshToken('revoked-refresh')
      ).rejects.toThrow('invalid_grant');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('TiktokBusinessProvider', () => {
    const tokenResponse = {
      code: 0,
      message: 'OK',
      data: {
        access_token: 'new-business-access',
        refresh_token: 'new-business-refresh',
        open_id: 'business-open-id',
      },
    };

    it('keeps the new tokens when the business profile lookup fails', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(response(tokenResponse))
        .mockImplementation(async () =>
          response({ code: 40001, message: 'Internal error', data: {} })
        ) as any;

      const result = await new TiktokBusinessProvider().refreshToken(
        'old-business-refresh'
      );

      expect(result).toMatchObject({
        accessToken: 'new-business-access',
        refreshToken: 'new-business-refresh',
        id: 'business-open-id',
      });
      expect(error).toHaveBeenCalled();
    });

    it('does not retry a rate-limited profile lookup during a refresh', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(response(tokenResponse))
        .mockImplementation(async () =>
          response({ code: 40100, message: 'Rate limit' }, 429)
        ) as any;

      const started = Date.now();
      const result = await new TiktokBusinessProvider().refreshToken(
        'old-business-refresh'
      );

      expect(result).toMatchObject({
        accessToken: 'new-business-access',
        refreshToken: 'new-business-refresh',
      });
      // One token call, one profile call, no 5 s retry waits.
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it('still throws when the refresh itself is rejected', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce(
        response({ code: 40102, message: 'refresh token expired', data: {} })
      ) as any;

      await expect(
        new TiktokBusinessProvider().refreshToken('revoked-business-refresh')
      ).rejects.toBeDefined();
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });
});
