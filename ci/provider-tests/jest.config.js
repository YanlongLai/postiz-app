// Standalone ts-jest config for the social-provider, token-refresh and
// analytics unit tests, and the orchestrator activity specs (the publish path:
// reconciliation, retries, network errors, story receipts), so CI does not
// need the Nx workspace (@nx/jest) or a full monorepo install. Dependencies
// come from this folder's exact-pinned package.json.
const path = require('path');

const repoRoot = path.resolve(__dirname, '../..');

module.exports = {
  rootDir: repoRoot,
  testEnvironment: 'node',
  modulePaths: [path.join(__dirname, 'node_modules')],
  transform: {
    '^.+\\.tsx?$': [
      require.resolve('ts-jest'),
      {
        tsconfig: path.join(repoRoot, 'tsconfig.base.json'),
        isolatedModules: true,
        diagnostics: false,
      },
    ],
  },
  moduleNameMapper: {
    '^@gitroom/helpers/(.*)$': '<rootDir>/libraries/helpers/src/$1',
    '^@gitroom/nestjs-libraries/(.*)$': '<rootDir>/libraries/nestjs-libraries/src/$1',
    '^@gitroom/orchestrator/(.*)$': '<rootDir>/apps/orchestrator/src/$1',
    '^@gitroom/backend/(.*)$': '<rootDir>/apps/backend/src/$1',
    // v2.26.1 services load these at import time; no spec here calls them.
    // Stubbed so the lane stays light (see stubs/unused-module.js).
    '^(@aws-sdk/client-kms|@aws-sdk/client-sesv2|resend|nodemailer|@sentry/nestjs|jsonwebtoken|bcrypt|evp_bytestokey)$':
      path.join(__dirname, 'stubs/$1.js'),
  },
  testMatch: [
    '<rootDir>/libraries/nestjs-libraries/src/integrations/social/*.(spec|test).ts',
    '<rootDir>/libraries/nestjs-libraries/src/integrations/*.(spec|test).ts',
    '<rootDir>/libraries/nestjs-libraries/src/database/prisma/integrations/*.(spec|test).ts',
    '<rootDir>/libraries/nestjs-libraries/src/database/prisma/posts/*.(spec|test).ts',
    // Publish-path activities (2026-12-09): before this, green CI said nothing
    // about apps/orchestrator, which only ran locally.
    // post.activity.ts imports nestjs-temporal-core, which loads @nestjs/core and
    // @temporalio/{client,common,worker,workflow} at import time: those pins in
    // package.json are needed even though no spec imports them directly.
    '<rootDir>/apps/orchestrator/src/activities/*.(spec|test).ts',
    '<rootDir>/apps/orchestrator/src/workflows/*.(spec|test).ts',
    '<rootDir>/apps/orchestrator/src/drain.spec.ts',
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    // Upstream v2.31.0 vitest spec; run with the workspace's vitest.
    '/integrations/social/linkedin\\.version\\.spec\\.ts$',
    // Needs packages this lane does not install
    '/database/prisma/posts/story-frame-receipts\\.spec\\.ts$',
  ],
};
