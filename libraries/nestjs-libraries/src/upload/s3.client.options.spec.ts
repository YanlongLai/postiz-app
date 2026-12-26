// The SDK and the other heavy imports are virtual mocks: the specs only look at
// what the two storage clients are built with and which URLs come back.
const clients: any[] = [];

jest.mock(
  '@aws-sdk/client-s3',
  () => {
    const command = () =>
      class {
        constructor(public input: any) {}
      };
    return {
      S3Client: class {
        middlewareStack = { add: jest.fn() };
        send = jest.fn().mockResolvedValue({});
        constructor(public config: any) {
          clients.push(this);
        }
      },
      UploadPartCommand: command(),
      ListPartsCommand: command(),
      CreateMultipartUploadCommand: command(),
      CompleteMultipartUploadCommand: command(),
      AbortMultipartUploadCommand: command(),
      PutObjectCommand: command(),
      GetObjectCommand: command(),
      DeleteObjectCommand: command(),
    };
  },
  { virtual: true }
);
jest.mock('@aws-sdk/s3-request-presigner', () => ({}), { virtual: true });
jest.mock('@aws-sdk/lib-storage', () => ({}), { virtual: true });
jest.mock(
  'file-type',
  () => ({
    fileTypeFromBuffer: async () => ({ ext: 'png', mime: 'image/png' }),
  }),
  { virtual: true }
);
jest.mock('multer', () => ({}), { virtual: true });
jest.mock('mime', () => ({}), { virtual: true });
jest.mock('mime-types', () => ({}), { virtual: true });
jest.mock('axios', () => ({}), { virtual: true });
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { processorEnabled: () => false },
}));
jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator',
  () => ({})
);
jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({})
);

const R2_ENDPOINT = 'https://account.r2.cloudflarestorage.com';
const credentials = { accessKeyId: 'key', secretAccessKey: 'secret' };

const originalEnv = process.env;

function load(env: Record<string, string>) {
  jest.resetModules();
  clients.length = 0;
  process.env = {
    ...originalEnv,
    CLOUDFLARE_ACCOUNT_ID: 'account',
    CLOUDFLARE_ACCESS_KEY: 'key',
    CLOUDFLARE_SECRET_ACCESS_KEY: 'secret',
    CLOUDFLARE_BUCKETNAME: 'bucket',
    CLOUDFLARE_BUCKET_URL: 'https://media.example.com',
    CLOUDFLARE_REGION: 'my-region',
    CLOUDFLARE_ENDPOINT: '',
    CLOUDFLARE_FORCE_PATH_STYLE: '',
    ...env,
  };

  const uploader = require('./r2.uploader');
  const { CloudflareStorage } = require('./cloudflare.storage');
  const storage = new CloudflareStorage(
    'account',
    'key',
    'secret',
    process.env.CLOUDFLARE_REGION,
    'bucket',
    process.env.CLOUDFLARE_BUCKET_URL
  );
  const [browserClient, storageClient] = clients;

  return { uploader, storage, browserClient, storageClient };
}

afterAll(() => {
  process.env = originalEnv;
});

describe('S3 client of the cloudflare storage provider', () => {
  it('keeps the R2 options when no endpoint is set', () => {
    // path style alone changes nothing
    const { browserClient, storageClient } = load({
      CLOUDFLARE_FORCE_PATH_STYLE: 'true',
    });

    expect(browserClient.config).toStrictEqual({
      region: 'auto',
      endpoint: R2_ENDPOINT,
      credentials,
    });
    expect(storageClient.config).toStrictEqual({
      region: 'my-region',
      endpoint: R2_ENDPOINT,
      credentials,
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  });

  it('applies the endpoint, region and path style to both clients', () => {
    const { browserClient, storageClient } = load({
      CLOUDFLARE_ENDPOINT: 'http://s3.local:3900',
      CLOUDFLARE_FORCE_PATH_STYLE: 'true',
    });

    for (const client of [browserClient, storageClient]) {
      expect(client.config).toStrictEqual({
        region: 'my-region',
        endpoint: 'http://s3.local:3900',
        forcePathStyle: true,
        credentials,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
    }
  });

  it('leaves path style off unless asked for', () => {
    const { browserClient, storageClient } = load({
      CLOUDFLARE_ENDPOINT: 'https://s3.example.com',
    });

    expect(browserClient.config.forcePathStyle).toBe(false);
    expect(storageClient.config.forcePathStyle).toBe(false);
  });

  it('builds public URLs from the bucket URL, not the endpoint', async () => {
    const { uploader, storage } = load({
      CLOUDFLARE_ENDPOINT: 'https://s3.example.com',
    });

    expect(storage.publicUrl('a.png')).toBe('https://media.example.com/a.png');
    expect(storage.isStoredUrl('https://media.example.com/a.png')).toBe(true);
    expect(storage.isStoredUrl('https://s3.example.com/bucket/a.png')).toBe(
      false
    );
    expect(
      await uploader.simpleUpload(Buffer.from('x'), 'a.png', 'image/png')
    ).toMatch(/^https:\/\/media\.example\.com\/[^/]+\.png$/);
  });
});
