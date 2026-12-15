// DappGo token fixes: the YouTube refresh cycle, the reconnect message naming
// what the chosen account owns, and analytics failures logged instead of hidden.
const mockChannelsList = jest.fn();
const mockReportsQuery = jest.fn();
jest.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: class { setCredentials() {} } },
    youtube: () => ({ channels: { list: mockChannelsList } }),
    youtubeAnalytics: () => ({ reports: { query: mockReportsQuery } }),
    oauth2: () => ({}),
  },
  // Virtual: the slim CI lane (ci/provider-tests) does not install googleapis.
}), { virtual: true });

import { YoutubeProvider } from './youtube.provider';

describe('YouTube token fixes', () => {
  const provider = new YoutubeProvider();
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    mockChannelsList.mockReset();
    mockReportsQuery.mockReset();
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errorLog.mockRestore());

  it('runs a refresh cycle (one-hour Google access tokens)', () => {
    expect(provider.refreshCron).toBe(true);
  });

  it('a reconnect with the wrong account names the channels that account owns', async () => {
    mockChannelsList.mockResolvedValue({ data: { items: [{ id: 'UC-personal' }, { id: 'UC-other' }] } });
    await expect(provider.reConnect('acct', 'UC-wanted', 'access')).rejects.toThrow(
      'Channel not found: the chosen Google account owns UC-personal, UC-other, not UC-wanted. Pick the account or brand account of that channel.'
    );
    mockChannelsList.mockResolvedValue({ data: { items: [] } });
    await expect(provider.reConnect('acct', 'UC-wanted', 'access')).rejects.toThrow(
      'owns no YouTube channel, not UC-wanted'
    );
  });

  it('channel analytics logs Google\'s status and reason, and never the token', async () => {
    mockReportsQuery.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 403'), {
        config: { headers: { Authorization: 'Bearer ya29.secret-token' } },
        response: {
          status: 403,
          data: { error: { message: 'Insufficient permission', errors: [{ reason: 'insufficientPermissions' }] } },
        },
      })
    );
    await expect(provider.analytics('UC-zh', 'ya29.secret-token', 7)).resolves.toEqual([]);
    expect(errorLog).toHaveBeenCalledTimes(1);
    const line = errorLog.mock.calls[0].join(' ');
    expect(line).toContain('YouTube channel analytics failed for UC-zh: status 403, reason insufficientPermissions');
    expect(line).toContain('Insufficient permission');
    expect(line).not.toContain('secret-token');
  });
});
