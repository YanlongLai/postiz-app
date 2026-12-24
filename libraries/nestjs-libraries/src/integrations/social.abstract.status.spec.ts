jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({
    getSsrfSafeAxios: jest.fn(),
    getSsrfSafeDispatcher: jest.fn(),
  })
);
jest.mock('@gitroom/helpers/utils/timer', () => ({
  timer: jest.fn(async () => {}),
}));
import { SocialAbstract } from './social.abstract';

class Provider extends SocialAbstract {
  identifier = 'test';
}

describe('the HTTP status of a failed platform call', () => {
  const original = global.fetch;
  afterEach(() => {
    global.fetch = original;
  });

  it.each([
    [400, 'bad_body'],
    [401, 'refresh_token'],
    [502, 'bad_body'],
    [500, 'bad_body'],
  ])('keeps status %s on a %s failure', async (status, type) => {
    global.fetch = jest.fn(async () => ({
      status,
      text: async () => '',
    })) as any;

    const failure = await new Provider()
      .fetch('https://example.test/posts?access_token=secret', {
        method: 'POST',
      })
      .catch((err) => err);

    expect(failure.type).toBe(type);
    expect(failure.details[0].status).toBe(status);
    // the workflow stores the serialized failure on the post
    const stored = JSON.stringify(failure);
    expect(stored).toContain(`"status":${status}`);
    expect(stored).not.toContain('secret');
  });

  it('keeps the status of a streamed upload', async () => {
    const failure = await (new Provider() as any)
      .runStreamedUpload(async () => {
        throw { response: { status: 503, data: {} } };
      })
      .catch((err: any) => err);

    expect(failure.details[0].status).toBe(503);
  });
});
