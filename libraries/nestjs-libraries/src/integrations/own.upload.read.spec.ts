jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({
    getSsrfSafeAxios: jest.fn(),
    getSsrfSafeDispatcher: jest.fn(),
  })
);
// Virtual: the slim CI lane (ci/provider-tests) does not install googleapis.
jest.mock('googleapis', () => ({ google: {} }), { virtual: true });
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getSsrfSafeAxios } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { ownUploadFile } from '@gitroom/nestjs-libraries/upload/own.upload.file';
import { SocialAbstract } from './social.abstract';
import { TiktokProvider } from './social/tiktok.provider';
import { YoutubeProvider } from './social/youtube.provider';

class Provider extends SocialAbstract {
  identifier = 'test';
}

const read = async (stream: any) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
};

describe('our own uploads are read from disk', () => {
  const env = { ...process.env };
  const originalFetch = global.fetch;
  const url = 'https://postiz.example.test/uploads/2026/12/27/a.mp4';
  const provider = new Provider() as any;
  const axios = jest.fn(async () => ({ data: Buffer.from('over http') }));
  const fetch = jest.fn();
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'own-upload-'));
    mkdirSync(join(directory, '2026/12/27'), { recursive: true });
    writeFileSync(join(directory, '2026/12/27/a.mp4'), '0123456789');
    process.env.FRONTEND_URL = 'https://postiz.example.test';
    process.env.UPLOAD_DIRECTORY = directory;
    process.env.STORAGE_PROVIDER = 'local';
    process.env.DAPPGO_READ_OWN_UPLOADS_FROM_DISK = 'true';
    (getSsrfSafeAxios as jest.Mock).mockReturnValue(axios);
    axios.mockClear();
    fetch.mockReset();
    global.fetch = fetch as any;
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    process.env = { ...env };
    global.fetch = originalFetch;
  });

  it('reads the whole file, its size, a range and a stream without HTTP', async () => {
    expect((await provider.readOrFetch(url)).toString()).toBe('0123456789');
    expect(await provider.mediaSize(url)).toBe(10);
    expect((await provider.mediaChunk(url, 2, 4)).toString()).toBe('234');
    expect(await read(await provider.mediaStream(url))).toBe('0123456789');
    expect(fetch).not.toHaveBeenCalled();
    expect(axios).not.toHaveBeenCalled();
  });

  it('does the same for the YouTube and TikTok readers', async () => {
    const youtube = new YoutubeProvider() as any;
    expect(await youtube.youtubeMediaSize(url)).toBe(10);
    expect(await read(await youtube.youtubeChunkStream(url, 7, 9))).toBe('789');

    const tiktok = new TiktokProvider() as any;
    const { body } = await tiktok.tiktokChunkStream(url, 0, 1);
    expect(await read(body)).toBe('01');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stays on HTTP while the switch is off', async () => {
    delete process.env.DAPPGO_READ_OWN_UPLOADS_FROM_DISK;
    expect((await provider.readOrFetch(url)).toString()).toBe('over http');
    expect(axios).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another host', 'https://cdn.example.test/uploads/2026/12/27/a.mp4'],
    ['a look-alike host', 'https://postiz.example.test.evil/uploads/a.mp4'],
    ['a missing file', 'https://postiz.example.test/uploads/none.mp4'],
    ['a directory', 'https://postiz.example.test/uploads/2026'],
    ['a query', `${url}?v=2`],
    ['a climb out', 'https://postiz.example.test/uploads/../../etc/hosts'],
  ])('leaves %s to HTTP', (_, other) => {
    expect(ownUploadFile(other)).toBeUndefined();
  });

  it('is only for local storage', () => {
    process.env.STORAGE_PROVIDER = 'cloudflare';
    expect(ownUploadFile(url)).toBeUndefined();
  });
});
