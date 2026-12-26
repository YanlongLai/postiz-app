import { S3ClientConfig } from '@aws-sdk/client-s3';

// The S3 client settings of the "cloudflare" storage provider. Without
// CLOUDFLARE_ENDPOINT this is Cloudflare R2; with it, any S3-compatible store.
export function s3EndpointOptions(accountId: string): S3ClientConfig {
  const endpoint = process.env.CLOUDFLARE_ENDPOINT?.trim();
  if (!endpoint) {
    return { endpoint: `https://${accountId}.r2.cloudflarestorage.com` };
  }

  return {
    endpoint,
    forcePathStyle: process.env.CLOUDFLARE_FORCE_PATH_STYLE === 'true',
    // Not every S3-compatible store handles the default checksums of the AWS
    // SDK, and a presigned part URL would carry the checksum of an empty body
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  };
}
