// Generates the Prisma client (types and enums only, no database) for the
// provider tests without the monorepo install.
//
// Prisma resolves `prisma` and `@prisma/client` from the schema's own folder.
// The real schema lives under libraries/, where CI has no node_modules, so
// Prisma would shell out to the workspace package manager (`pnpm add ...`) and
// either fail (no pnpm on the runner) or install the whole monorepo. Generate
// from a throwaway copy of the schema inside this folder instead, and forbid
// any auto-install.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const source = path.resolve(
  __dirname,
  '../../libraries/nestjs-libraries/src/database/prisma/schema.prisma'
);
const workDir = path.join(__dirname, 'node_modules', '.provider-tests-prisma');
const copy = path.join(workDir, 'schema.prisma');

fs.mkdirSync(workDir, { recursive: true });
fs.copyFileSync(source, copy);

execFileSync(
  process.execPath,
  [require.resolve('prisma/build/index.js'), 'generate', '--schema', copy],
  {
    cwd: __dirname,
    stdio: 'inherit',
    env: { ...process.env, PRISMA_GENERATE_SKIP_AUTOINSTALL: 'true' },
  }
);

const generated = path.join(__dirname, 'node_modules', '.prisma', 'client', 'index.js');
if (!fs.existsSync(generated)) {
  throw new Error(`Prisma client was not generated at ${generated}`);
}
