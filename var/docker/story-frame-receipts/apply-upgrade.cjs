'use strict';
// Explicit operator step only. Never called from application startup.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const fail = (code) => { const e = new Error(code); e.safeCode = code; throw e; };
const digest = (data) => createHash('sha256').update(data).digest('hex');
const CATALOG_SQL = `SELECT jsonb_build_object(
 'columns', (SELECT jsonb_agg(jsonb_build_array(c.relname,a.attname,
   format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_get_expr(d.adbin,d.adrelid))
   ORDER BY c.relname,a.attname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   JOIN pg_attribute a ON a.attrelid=c.oid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
   WHERE n.nspname='public' AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped
   AND c.relname<>'_prisma_migrations'
   -- Integration.customName is an independently-owned additive extension
   -- applied by apply-schema.cjs after the v2.25 upgrade. Exclude only that
   -- one documented column so repeated schema runs remain idempotent while
   -- all other catalog drift still fails closed against this plan.
   AND NOT (c.relname='Integration' AND a.attname='customName')),
 'constraints', (SELECT jsonb_agg(jsonb_build_array(c.relname,k.conname,pg_get_constraintdef(k.oid))
   ORDER BY c.relname,k.conname) FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid
   JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname<>'_prisma_migrations'),
 'indexes', (SELECT jsonb_agg(jsonb_build_array(tablename,indexname,indexdef) ORDER BY tablename,indexname)
   FROM pg_indexes WHERE schemaname='public' AND tablename<>'_prisma_migrations'),
 'enums', (SELECT jsonb_agg(jsonb_build_array(t.typname,e.enumlabel,e.enumsortorder) ORDER BY t.typname,e.enumsortorder)
   FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace
   WHERE n.nspname='public'))::text AS catalog`;

async function schemaDigest(db) {
  const rows = await db.$queryRawUnsafe(CATALOG_SQL);
  if (rows.length !== 1 || typeof rows[0].catalog !== 'string') fail('postiz_upgrade_catalog_invalid');
  return digest(rows[0].catalog);
}

const DESTRUCTIVE_SQL = /\b(?:DROP\s+(?:TABLE|COLUMN|TYPE|SCHEMA)|TRUNCATE|DELETE\s+FROM|UPDATE\s+\")/i;
const splitStatements = (sql) => sql.replace(/^\s*--[^\n]*(?:\n|$)/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
const isDigest = (value) => /^[0-9a-f]{64}$/.test(value);
// v2.26.1 part 2: CREATE INDEX CONCURRENTLY on existing tables. Each statement
// runs on its own (PostgreSQL refuses CONCURRENTLY inside a transaction) and
// carries IF NOT EXISTS so an interrupted run can be resumed.
const CONCURRENT_INDEX = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+"([A-Za-z0-9_]+)"\s+ON\s+"[A-Za-z0-9_]+"\s*\([^;]*\)$/;

function loadPlan(directory = __dirname) {
  const plan = JSON.parse(readFileSync(join(directory, 'upgrade-v225.json'), 'utf8'));
  const sql = readFileSync(join(directory, 'upgrade-v225.sql'), 'utf8');
  if (plan.version !== 'postiz-v2.25.0' ||
      !['baseline_sha256', 'target_sha256', 'sql_sha256'].every((k) => isDigest(plan[k])) ||
      digest(sql) !== plan.sql_sha256) fail('postiz_upgrade_plan_invalid');
  const statements = splitStatements(sql);
  if (statements.length !== plan.statement_count || !statements.length || DESTRUCTIVE_SQL.test(sql)) {
    fail('postiz_upgrade_sql_invalid');
  }
  return { plan, statements, concurrent: [], indexNames: [] };
}

function loadPlanV2261(directory = __dirname) {
  const plan = JSON.parse(readFileSync(join(directory, 'upgrade-v2261.json'), 'utf8'));
  const sql = readFileSync(join(directory, 'upgrade-v2261.sql'), 'utf8');
  const concurrentSql = readFileSync(join(directory, 'upgrade-v2261-concurrent.sql'), 'utf8');
  if (plan.version !== 'postiz-v2.26.1' ||
      !['baseline_sha256', 'intermediate_sha256', 'target_sha256', 'sql_sha256', 'concurrent_sql_sha256']
        .every((k) => isDigest(plan[k])) ||
      digest(sql) !== plan.sql_sha256 || digest(concurrentSql) !== plan.concurrent_sql_sha256) {
    fail('postiz_upgrade_plan_invalid');
  }
  const statements = splitStatements(sql);
  const concurrent = splitStatements(concurrentSql);
  if (statements.length !== plan.statement_count || !statements.length || DESTRUCTIVE_SQL.test(sql) ||
      statements.some((s) => /\bCONCURRENTLY\b/i.test(s))) fail('postiz_upgrade_sql_invalid');
  if (concurrent.length !== plan.concurrent_statement_count || !concurrent.length ||
      concurrent.some((s) => !CONCURRENT_INDEX.test(s))) fail('postiz_upgrade_concurrent_sql_invalid');
  const indexNames = concurrent.map((s) => CONCURRENT_INDEX.exec(s)[1]);
  if (new Set(indexNames).size !== indexNames.length) fail('postiz_upgrade_concurrent_sql_invalid');
  return { plan, statements, concurrent, indexNames };
}

// v2.26.4: additive columns only, one transaction like v2.25.
function loadPlanV2264(directory = __dirname) {
  const plan = JSON.parse(readFileSync(join(directory, 'upgrade-v2264.json'), 'utf8'));
  const sql = readFileSync(join(directory, 'upgrade-v2264.sql'), 'utf8');
  if (plan.version !== 'postiz-v2.26.4' ||
      !['baseline_sha256', 'target_sha256', 'sql_sha256'].every((k) => isDigest(plan[k])) ||
      digest(sql) !== plan.sql_sha256) fail('postiz_upgrade_plan_invalid');
  const statements = splitStatements(sql);
  if (statements.length !== plan.statement_count || !statements.length || DESTRUCTIVE_SQL.test(sql) ||
      /\b(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\b/i.test(sql)) fail('postiz_upgrade_sql_invalid');
  return { plan, statements, concurrent: [], indexNames: [] };
}

// v2.31.0: additive columns only, one transaction.
function loadPlanV2310(directory = __dirname) {
  const plan = JSON.parse(readFileSync(join(directory, 'upgrade-v2310.json'), 'utf8'));
  const sql = readFileSync(join(directory, 'upgrade-v2310.sql'), 'utf8');
  if (plan.version !== 'postiz-v2.31.0' ||
      !['baseline_sha256', 'target_sha256', 'sql_sha256'].every((k) => isDigest(plan[k])) ||
      digest(sql) !== plan.sql_sha256) fail('postiz_upgrade_plan_invalid');
  const statements = splitStatements(sql);
  if (statements.length !== plan.statement_count || !statements.length || DESTRUCTIVE_SQL.test(sql) ||
      /\b(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\b/i.test(sql)) fail('postiz_upgrade_sql_invalid');
  return { plan, statements, concurrent: [], indexNames: [] };
}

// Catalog digest with the named indexes left out: the state between part 1
// (committed) and part 2 (some or none of its indexes built yet).
async function schemaDigestWithout(db, indexNames) {
  const rows = await db.$queryRawUnsafe(CATALOG_SQL);
  if (rows.length !== 1 || typeof rows[0].catalog !== 'string') fail('postiz_upgrade_catalog_invalid');
  const catalog = JSON.parse(rows[0].catalog);
  const skip = new Set(indexNames);
  catalog.indexes = (catalog.indexes || []).filter((entry) => !skip.has(entry[1]));
  return digest(JSON.stringify(catalog));
}

async function invalidIndexes(db, indexNames) {
  const rows = await db.$queryRawUnsafe(`SELECT c.relname AS name FROM pg_index i
    JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND NOT i.indisvalid`);
  const wanted = new Set(indexNames);
  return rows.map((row) => row.name).filter((name) => wanted.has(name));
}

// Part 1: one transaction, exclusive locks, baseline -> expected digest.
async function applyTransactional(db, plan, statements, expectedAfter, { apply, lockName }) {
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL search_path TO public");
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout TO '5s'");
    if (apply) {
      await tx.$queryRawUnsafe(`SELECT true AS locked FROM pg_advisory_xact_lock(hashtext('${lockName}'))`);
    }
    const before = await schemaDigest(tx);
    if (before === plan.target_sha256) return 'verified';
    if (apply) {
      // Lock existing relations before validating. Concurrent DDL changing the
      // reviewed catalog either waits or causes a bounded atomic rollback.
      const rows = await tx.$queryRawUnsafe("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
      if (!rows.length) fail('postiz_upgrade_baseline_missing');
      for (const row of rows) {
        await tx.$executeRawUnsafe('LOCK TABLE public."' + row.tablename.replaceAll('"', '""') + '" IN ACCESS EXCLUSIVE MODE');
      }
    }
    if (before !== plan.baseline_sha256) fail('postiz_upgrade_baseline_mismatch');
    if (!apply) fail('postiz_upgrade_not_applied');
    for (const statement of statements) await tx.$executeRawUnsafe(statement);
    if (await expectedAfter(tx) !== true) fail('postiz_upgrade_target_mismatch');
    return 'applied';
  }, { maxWait: 5000, timeout: 60000 });
}

async function applyV225(db, { apply = false, directory = __dirname } = {}) {
  const { plan, statements } = loadPlan(directory);
  const status = await applyTransactional(db, plan, statements,
    async (tx) => (await schemaDigest(tx)) === plan.target_sha256,
    { apply, lockName: 'dappgo-postiz-upgrade-v225' });
  return { status, version: plan.version, sql_sha256: plan.sql_sha256 };
}

async function applyV2261(db, { apply = false, directory = __dirname } = {}) {
  const { plan, statements, concurrent, indexNames } = loadPlanV2261(directory);
  const result = (status) => ({ status, version: plan.version, sql_sha256: plan.sql_sha256,
    concurrent_sql_sha256: plan.concurrent_sql_sha256 });
  const full = await schemaDigest(db);
  if (full === plan.target_sha256) {
    if ((await invalidIndexes(db, indexNames)).length) fail('postiz_upgrade_invalid_index');
    return result('verified');
  }
  let partOne = 'resumed';
  if (await schemaDigestWithout(db, indexNames) !== plan.intermediate_sha256) {
    partOne = await applyTransactional(db, plan, statements,
      async (tx) => (await schemaDigestWithout(tx, indexNames)) === plan.intermediate_sha256,
      { apply, lockName: 'dappgo-postiz-upgrade-v2261' });
    if (partOne === 'verified') return result('verified');
  }
  if (!apply) fail('postiz_upgrade_not_applied');
  // An interrupted CONCURRENTLY build leaves an INVALID index that IF NOT
  // EXISTS would silently keep: stop and let the operator drop it.
  if ((await invalidIndexes(db, indexNames)).length) fail('postiz_upgrade_invalid_index');
  for (const statement of concurrent) await db.$executeRawUnsafe(statement);
  if ((await invalidIndexes(db, indexNames)).length) fail('postiz_upgrade_invalid_index');
  if (await schemaDigest(db) !== plan.target_sha256) fail('postiz_upgrade_target_mismatch');
  return result(partOne === 'resumed' ? 'resumed' : 'applied');
}

async function applyV2264(db, { apply = false, directory = __dirname } = {}) {
  const { plan, statements } = loadPlanV2264(directory);
  const status = await applyTransactional(db, plan, statements,
    async (tx) => (await schemaDigest(tx)) === plan.target_sha256,
    { apply, lockName: 'dappgo-postiz-upgrade-v2264' });
  return { status, version: plan.version, sql_sha256: plan.sql_sha256 };
}

async function applyV2310(db, { apply = false, directory = __dirname } = {}) {
  const { plan, statements } = loadPlanV2310(directory);
  const status = await applyTransactional(db, plan, statements,
    async (tx) => (await schemaDigest(tx)) === plan.target_sha256,
    { apply, lockName: 'dappgo-postiz-upgrade-v2310' });
  return { status, version: plan.version, sql_sha256: plan.sql_sha256 };
}

// Plans run in order; a later plan's baseline is the earlier plan's target.
// A database already past a plan reports it verified instead of failing its baseline.
async function applyUpgrade(db, { apply = false, directory = __dirname } = {}) {
  const v2310 = loadPlanV2310(directory);
  const v2264 = loadPlanV2264(directory);
  const v2261 = loadPlanV2261(directory);
  const v225 = loadPlan(directory);
  if (v2261.plan.baseline_sha256 !== v225.plan.target_sha256 ||
      v2264.plan.baseline_sha256 !== v2261.plan.target_sha256 ||
      v2310.plan.baseline_sha256 !== v2264.plan.target_sha256) fail('postiz_upgrade_plan_chain_invalid');
  const verified = (p) => ({ status: 'verified', version: p.plan.version, sql_sha256: p.plan.sql_sha256 });
  const full = await schemaDigest(db);
  const past2264 = full === v2310.plan.target_sha256;
  const past2261 = past2264 || full === v2264.plan.target_sha256;
  const past225 = past2261 || full === v2261.plan.target_sha256 ||
    (await schemaDigestWithout(db, v2261.indexNames)) === v2261.plan.intermediate_sha256;
  const first = past225 ? verified(v225) : await applyV225(db, { apply, directory });
  if (past2261 && (await invalidIndexes(db, v2261.indexNames)).length) fail('postiz_upgrade_invalid_index');
  const second = past2261
    ? { ...verified(v2261), concurrent_sql_sha256: v2261.plan.concurrent_sql_sha256 }
    : await applyV2261(db, { apply, directory });
  const third = past2264 ? verified(v2264) : await applyV2264(db, { apply, directory });
  const fourth = await applyV2310(db, { apply, directory });
  const plans = [first, second, third, fourth];
  const status = plans.every((p) => p.status === 'verified') ? 'verified' : 'applied';
  return { status, version: v2310.plan.version, plans };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !['--check', '--apply'].includes(args[0])) {
    console.error('Usage: apply-upgrade.cjs --check|--apply'); process.exitCode = 64;
  } else {
    const { PrismaClient } = require('@prisma/client');
    const db = new PrismaClient();
    applyUpgrade(db, { apply: args[0] === '--apply' })
      .then((r) => console.log(JSON.stringify(r)))
      .catch((e) => { console.error(JSON.stringify({ status: 'failed', reason: e.safeCode || 'postiz_upgrade_database_operation_failed' })); process.exitCode = 1; })
      .finally(() => db.$disconnect());
  }
}
module.exports = { CATALOG_SQL, schemaDigest, schemaDigestWithout, loadPlan, loadPlanV2261, loadPlanV2264, loadPlanV2310,
  applyV225, applyV2261, applyV2264, applyV2310, applyUpgrade };
