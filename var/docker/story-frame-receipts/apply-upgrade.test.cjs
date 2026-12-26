'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { CATALOG_SQL, applyV225: applyUpgrade, loadPlan, loadPlanV2261, loadPlanV2264, loadPlanV2310, schemaDigest } = require('./apply-upgrade.cjs');
const hash = (s) => createHash('sha256').update(s).digest('hex');
const fixture = (t, options = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'postiz-upgrade-plan-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const sql = options.sql || 'ALTER TABLE "Media" ADD COLUMN status text;';
  const plan = { version: 'postiz-v2.25.0', baseline_sha256: hash('baseline'), target_sha256: hash('target'),
    sql_sha256: hash(sql), statement_count: 1, ...options.plan };
  writeFileSync(join(directory, 'upgrade-v225.sql'), sql);
  writeFileSync(join(directory, 'upgrade-v225.json'), JSON.stringify(plan));
  return directory;
};
const db = (catalogs, executionError) => {
  const executed = [];
  const tx = {
    $executeRawUnsafe: async (statement) => {
      executed.push(statement);
      if (executionError && statement.startsWith('ALTER')) throw new Error('synthetic-private-error');
    },
    $queryRawUnsafe: async (query) => query.includes('AS catalog') ? [{ catalog: catalogs.shift() }]
      : query.includes('SELECT tablename') ? [{ tablename: 'Media' }] : [{ locked: true }],
  };
  return { executed, $transaction: async (fn, options) => {
    assert.equal(options.timeout, 60000); return fn(tx);
  } };
};
test('checked-in upgrade SQL, count and digest are bound to one plan', () => {
  const result = loadPlan();
  assert.equal(result.statements.length, 80);
  assert.equal(result.plan.sql_sha256, hash(readFileSync(join(__dirname, 'upgrade-v225.sql'))));
});
test('check rejects unapplied baseline without mutation', async (t) => {
  const client = db(['baseline']);
  await assert.rejects(applyUpgrade(client, { directory: fixture(t) }), /postiz_upgrade_not_applied/);
  assert(!client.executed.some((s) => s.startsWith('ALTER') || s.startsWith('LOCK')));
});
test('unrecognized live baseline is not accepted as an upgrade', async (t) => {
  const client = db(['unrelated']);
  await assert.rejects(applyUpgrade(client, { apply: true, directory: fixture(t) }), /baseline_mismatch/);
  assert(!client.executed.some((s) => s.startsWith('ALTER')));
});
test('already upgraded catalog is idempotent', async (t) => {
  const client = db(['target']);
  assert.equal((await applyUpgrade(client, { apply: true, directory: fixture(t) })).status, 'verified');
  assert(!client.executed.some((s) => s.startsWith('ALTER') || s.startsWith('LOCK')));
});
test('applies only after locked baseline and verifies target in transaction', async (t) => {
  const client = db(['baseline', 'target']);
  assert.equal((await applyUpgrade(client, { apply: true, directory: fixture(t) })).status, 'applied');
  assert(client.executed.indexOf('LOCK TABLE public."Media" IN ACCESS EXCLUSIVE MODE') < client.executed.indexOf('ALTER TABLE "Media" ADD COLUMN status text'));
});
test('incorrect resulting catalog rejects transaction', async (t) => {
  await assert.rejects(applyUpgrade(db(['baseline', 'partial']), { apply: true, directory: fixture(t) }), /target_mismatch/);
});
test('DDL error propagates to rollback instead of success', async (t) => {
  await assert.rejects(applyUpgrade(db(['baseline'], true), { apply: true, directory: fixture(t) }), /synthetic-private-error/);
});
test('invalid catalog cannot be hashed as a healthy identity', async () => {
  await assert.rejects(schemaDigest({ $queryRawUnsafe: async () => [] }), /catalog_invalid/);
});
test('v2.25 catalog excludes only the independently-owned Integration.customName extension', () => {
  assert.match(CATALOG_SQL, /c\.relname<>'_prisma_migrations'/);
  assert.match(CATALOG_SQL, /NOT \(c\.relname='Integration' AND a\.attname='customName'\)/);
});
for (const sql of ['DROP TABLE "Media";', 'ALTER TABLE "Media" DROP COLUMN path;', 'TRUNCATE "Media";', 'DELETE FROM "Media";', 'UPDATE "Media" SET path=1;']) {
  test('rejects destructive migration ' + sql.split(' ')[0], (t) => {
    assert.throws(() => loadPlan(fixture(t, { sql })), /sql_invalid/);
  });
}
test('rejects changed bytes and invalid identity/count', (t) => {
  for (const plan of [{ sql_sha256: '0'.repeat(64) }, { baseline_sha256: 'invalid' }, { version: 'unreviewed' }, { statement_count: 2 }]) {
    assert.throws(() => loadPlan(fixture(t, { plan })), /plan_invalid|sql_invalid/);
  }
});

// v2.26.1 plan (two parts). Real-database behaviour (apply, re-apply, check,
// interrupted part 2, INVALID leftover index, drift) is exercised by the
// synthetic drill on the production Postgres image; these bind the files.
test('checked-in v2.26.1 plan binds both SQL parts and chains onto the v2.25 target', () => {
  const v2261 = loadPlanV2261();
  assert.equal(v2261.statements.length, 32);
  assert.equal(v2261.concurrent.length, 10);
  assert.equal(v2261.plan.sql_sha256, hash(readFileSync(join(__dirname, 'upgrade-v2261.sql'))));
  assert.equal(v2261.plan.concurrent_sql_sha256, hash(readFileSync(join(__dirname, 'upgrade-v2261-concurrent.sql'))));
  assert.equal(v2261.plan.baseline_sha256, loadPlan().plan.target_sha256);
  assert(v2261.statements.every((s) => !/CONCURRENTLY/i.test(s)));
});
const fixture2261 = (t, { sql, concurrent, plan } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'postiz-upgrade-2261-'));
  t.after(() => rmSync(directory, { recursive: true }));
  sql = sql || 'ALTER TABLE "Post" ADD COLUMN "batchId" TEXT;';
  concurrent = concurrent || 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_batchId_idx" ON "Post"("batchId");';
  writeFileSync(join(directory, 'upgrade-v2261.sql'), sql);
  writeFileSync(join(directory, 'upgrade-v2261-concurrent.sql'), concurrent);
  writeFileSync(join(directory, 'upgrade-v2261.json'), JSON.stringify({ version: 'postiz-v2.26.1',
    baseline_sha256: hash('b'), intermediate_sha256: hash('i'), target_sha256: hash('t'),
    sql_sha256: hash(sql), statement_count: 1, concurrent_sql_sha256: hash(concurrent),
    concurrent_statement_count: 1, ...plan }));
  return directory;
};
test('v2.26.1 fixture plan loads', (t) => {
  assert.deepEqual(loadPlanV2261(fixture2261(t)).indexNames, ['Post_batchId_idx']);
});
for (const concurrent of [
  'CREATE INDEX CONCURRENTLY "Post_batchId_idx" ON "Post"("batchId");',
  'CREATE INDEX "Post_batchId_idx" ON "Post"("batchId");',
  'DROP INDEX CONCURRENTLY "Post_batchId_idx";',
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_batchId_idx" ON "Post"("batchId"); DELETE FROM "Post"',
]) {
  test('part 2 accepts only resumable CREATE INDEX CONCURRENTLY: ' + concurrent.slice(0, 40), (t) => {
    assert.throws(() => loadPlanV2261(fixture2261(t, { concurrent, plan: { concurrent_statement_count: concurrent.split(';').filter((x) => x.trim()).length } })),
      /concurrent_sql_invalid/);
  });
}
test('part 1 rejects CONCURRENTLY, destructive SQL and changed bytes', (t) => {
  assert.throws(() => loadPlanV2261(fixture2261(t, { sql: 'CREATE INDEX CONCURRENTLY "x" ON "Post"("id");' })), /sql_invalid/);
  assert.throws(() => loadPlanV2261(fixture2261(t, { sql: 'ALTER TABLE "Post" DROP COLUMN "x";' })), /sql_invalid/);
  assert.throws(() => loadPlanV2261(fixture2261(t, { plan: { sql_sha256: '0'.repeat(64) } })), /plan_invalid/);
  assert.throws(() => loadPlanV2261(fixture2261(t, { plan: { intermediate_sha256: 'x' } })), /plan_invalid/);
});

// v2.26.4 plan: additive columns in one transaction, chained onto the v2.26.1 target.
// Real-database behaviour (apply from v2.25 and from v2.26.1, re-apply, drift) is in
// the drill on the production Postgres image with a schema-only production copy.
test('checked-in v2.26.4 plan binds its SQL and chains onto the v2.26.1 target', () => {
  const v2264 = loadPlanV2264();
  assert.equal(v2264.plan.version, 'postiz-v2.26.4');
  assert.equal(v2264.statements.length, 3);
  assert.equal(v2264.plan.sql_sha256, hash(readFileSync(join(__dirname, 'upgrade-v2264.sql'))));
  assert.equal(v2264.plan.baseline_sha256, loadPlanV2261().plan.target_sha256);
  assert(v2264.statements.every((s) => /^ALTER TABLE "(?:User|Credits|Post)" ADD COLUMN/.test(s)));
});
const fixture2264 = (t, { sql, plan } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'postiz-upgrade-2264-'));
  t.after(() => rmSync(directory, { recursive: true }));
  sql = sql || 'ALTER TABLE "Post" ADD COLUMN "publishedAt" TIMESTAMP(3);';
  writeFileSync(join(directory, 'upgrade-v2264.sql'), sql);
  writeFileSync(join(directory, 'upgrade-v2264.json'), JSON.stringify({ version: 'postiz-v2.26.4',
    baseline_sha256: hash('b'), target_sha256: hash('t'), sql_sha256: hash(sql), statement_count: 1, ...plan }));
  return directory;
};
test('v2.26.4 plan rejects indexes, destructive SQL, changed bytes and a wrong version', (t) => {
  assert.equal(loadPlanV2264(fixture2264(t)).statements.length, 1);
  assert.throws(() => loadPlanV2264(fixture2264(t, { sql: 'CREATE INDEX "x" ON "Post"("id");' })), /sql_invalid/);
  assert.throws(() => loadPlanV2264(fixture2264(t, { sql: 'DROP INDEX "Post_deletedAt_idx";' })), /sql_invalid/);
  assert.throws(() => loadPlanV2264(fixture2264(t, { sql: 'ALTER TABLE "Post" DROP COLUMN "x";' })), /sql_invalid/);
  assert.throws(() => loadPlanV2264(fixture2264(t, { plan: { sql_sha256: '0'.repeat(64) } })), /plan_invalid/);
  assert.throws(() => loadPlanV2264(fixture2264(t, { plan: { version: 'postiz-v2.26.1' } })), /plan_invalid/);
  assert.throws(() => loadPlanV2264(fixture2264(t, { plan: { statement_count: 2 } })), /sql_invalid/);
});

test('v2.31.0 plan is two additive columns chained after v2.26.4', () => {
  const v2310 = loadPlanV2310();
  assert.equal(v2310.plan.version, 'postiz-v2.31.0');
  assert.equal(v2310.statements.length, 2);
  assert.equal(v2310.plan.baseline_sha256, loadPlanV2264().plan.target_sha256);
  assert(v2310.statements.every((s) => /^ALTER TABLE "(?:Organization|Post)" ADD COLUMN/.test(s)));
});
