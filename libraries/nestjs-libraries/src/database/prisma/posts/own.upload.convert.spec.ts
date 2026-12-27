jest.mock(
  '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher',
  () => ({
    getSsrfSafeAxios: jest.fn(),
    getSsrfSafeDispatcher: jest.fn(),
  })
);
// Only the media rewrite runs here: the other services, and the packages they
// load that this light lane does not install, are left out.
jest.mock(
  '@gitroom/nestjs-libraries/integrations/integration.manager',
  () => ({})
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({})
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/media/media.service',
  () => ({})
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({})
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/automations/automation.service',
  () => ({})
);
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({})
);
jest.mock(
  '@gitroom/nestjs-libraries/short-linking/short.link.service',
  () => ({})
);
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({}));
jest.mock('@gitroom/nestjs-libraries/openai/openai.service', () => ({}));
jest.mock(
  '@gitroom/nestjs-libraries/openai/extract.content.service',
  () => ({})
);
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({}));
jest.mock('@gitroom/nestjs-libraries/dtos/posts/create.post.dto', () => ({}));
jest.mock('@gitroom/helpers/utils/sanitize.post.content', () => ({}));
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import sharp from 'sharp';
import { getSsrfSafeAxios } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { PostsService } from './posts.service';

describe('converting our own PNG to JPEG', () => {
  const env = { ...process.env };
  let directory: string;

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    process.env = { ...env };
  });

  it('reads the upload from disk, not over HTTP', async () => {
    directory = mkdtempSync(join(tmpdir(), 'own-convert-'));
    await sharp({
      create: { width: 2, height: 2, channels: 3, background: '#000' },
    })
      .png()
      .toFile(join(directory, 'a.png'));
    process.env.FRONTEND_URL = 'https://postiz.example.test';
    process.env.UPLOAD_DIRECTORY = directory;
    process.env.STORAGE_PROVIDER = 'local';
    process.env.DAPPGO_READ_OWN_UPLOADS_FROM_DISK = 'true';
    const get = jest.fn();
    (getSsrfSafeAxios as jest.Mock).mockReturnValue({ get });
    const uploadFile = jest.fn(async ({ buffer }: any) => {
      expect((await sharp(buffer).metadata()).format).toBe('jpeg');
      return { path: 'https://postiz.example.test/uploads/a.jpg' };
    });

    const service = Object.assign(Object.create(PostsService.prototype), {
      storage: { uploadFile },
      _postRepository: { updateImages: jest.fn() },
    });
    const [media] = await service.updateMedia(
      'post',
      [{ path: 'https://postiz.example.test/uploads/a.png' }],
      true
    );

    expect(media.path).toBe('https://postiz.example.test/uploads/a.jpg');
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
  });
});
