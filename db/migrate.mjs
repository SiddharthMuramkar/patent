#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const BOOTSTRAP_SQL = path.join(__dirname, 'bootstrap-roles.sql');
const VERIFY_ROLES_SQL = path.join(__dirname, 'verify-roles.sql');

const require = createRequire(import.meta.url);
let pg;
try {
  pg = require(path.join(REPO_ROOT, 'web', 'node_modules', 'pg'));
} catch {
  pg = require('pg');
}
const { Client } = pg;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '']);

const PRE_TRACKING_SENTINELS = new Map([
  ['001_foundation.sql', "to_regclass('patent.revisions')"],
  ['002_grounded_drafts.sql', "to_regclass('patent.drafts')"],
  ['015_recovery.sql', "EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('patent.jobs') AND attname = 'lease_token')"],
  ['016_docx.sql', "to_regclass('patent.docx_exports')"],
  ['017_drawings.sql', "EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('patent.revisions') AND attname = 'drawing_files')"],
  ['018_evidence_followup.sql', "to_regclass('patent.evidence_followups')"],
  ['019_inference_gate.sql', "to_regclass('patent.inference_route_approvals')"],
  ['020_public_reference_quota.sql', "to_regclass('patent.public_reference_quota')"],
  ['021_frozen_drafting.sql', "EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'patent' AND p.proname = 'read_evidence_followups')"],
  ['022_dual_mode_tenancy.sql', "to_regclass('patent.tenants')"],
  ['023_phase1_core.sql', "to_regclass('patent.workflow_commands')"],
  ['024_kg_claims_verification.sql', "to_regclass('patent.kg_revisions')"],
  ['025_render_packages_evals.sql', "to_regclass('patent.filing_packages')"],
  ['026_search_ids.sql', "to_regclass('patent.search_litigation_holds')"],
  ['027_word_addin.sql', "to_regclass('patent.word_addin_revisions')"],
  ['028_drawings.sql', "to_regclass('patent.drawing_revisions')"],
  ['029_profiles.sql', "to_regclass('patent.international_profiles')"],
  ['030_docket_enterprise.sql', "to_regclass('patent.deadline_rule_packs')"],
]);

function parseArgs(argv) {
  const opts = {
    bootstrap: false,
    verifyRoles: false,
    db: null,
    dryRun: false,
    allowRemote: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bootstrap') {
      opts.bootstrap = true;
    } else if (arg === '--verify-roles') {
      opts.verifyRoles = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--allow-remote') {
      opts.allowRemote = true;
    } else if (arg === '--db') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--db requires a database name');
      }
      opts.db = value;
      i += 1;
    } else if (arg.startsWith('--db=')) {
      opts.db = arg.slice('--db='.length);
      if (!opts.db) throw new Error('--db requires a database name');
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node db/migrate.mjs [--bootstrap] [--verify-roles] [--db <name>] [--dry-run] [--allow-remote]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function resolveDsn(opts) {
  const raw = process.env.PATENT_MIGRATE_DATABASE_URL || process.env.PATENT_TEST_ADMIN_DATABASE_URL;
  if (!raw) {
    throw new Error('Set PATENT_MIGRATE_DATABASE_URL or PATENT_TEST_ADMIN_DATABASE_URL');
  }
  const url = new URL(raw);
  if (opts.db) {
    if (!/^[A-Za-z_][A-Za-z0-9_$-]*$/.test(opts.db)) {
      throw new Error(`Invalid database name: ${opts.db}`);
    }
    url.pathname = `/${opts.db}`;
  }
  const host = url.hostname.toLowerCase();
  if (!opts.allowRemote && !LOCAL_HOSTS.has(host)) {
    throw new Error(`Refusing to migrate non-local host "${host}" without --allow-remote`);
  }
  return url.toString();
}

function sha256(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function stripOuterTransaction(sql) {
  const trimmed = sql.trim();
  const hasLeadingBegin = /^(?:--[^\n]*\n|\s)*BEGIN\s*;/i.test(trimmed);
  const hasTrailingCommit = /COMMIT\s*;\s*(?:--[^\n]*\s*)*$/i.test(trimmed);
  if (!hasLeadingBegin || !hasTrailingCommit) {
    return sql;
  }
  return trimmed
    .replace(/^((?:--[^\n]*\n|\s)*)BEGIN\s*;/i, '$1')
    .replace(/COMMIT\s*;(\s*(?:--[^\n]*\s*)*)$/i, '$1');
}

function listMigrations() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((file) => {
      const fullPath = path.join(MIGRATIONS_DIR, file);
      const sql = fs.readFileSync(fullPath, 'utf8');
      return { version: file, fullPath, sql, checksum: sha256(sql) };
    });
}

async function ensureTrackingTable(client) {
  await client.query('CREATE SCHEMA IF NOT EXISTS patent AUTHORIZATION patent_schema');
  await client.query('SET ROLE patent_schema');
  await client.query(`
    CREATE TABLE IF NOT EXISTS patent.schema_migrations (
      version text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE patent.schema_migrations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE patent.schema_migrations FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS schema_migrations_owner ON patent.schema_migrations;
    CREATE POLICY schema_migrations_owner ON patent.schema_migrations
      FOR ALL TO PUBLIC
      USING (current_user = 'patent_schema')
      WITH CHECK (current_user = 'patent_schema');
    REVOKE ALL ON TABLE patent.schema_migrations FROM PUBLIC;
    REVOKE ALL ON TABLE patent.schema_migrations
      FROM patent_web, patent_worker, dbos_worker, search_worker, drafting_worker;
  `);
}

async function detectPreTrackingApplied(client, migrations) {
  const existing = await client.query('SELECT version, checksum FROM patent.schema_migrations');
  if (existing.rowCount > 0) {
    return new Map(existing.rows.map((r) => [r.version, r.checksum]));
  }
  const applied = new Map();
  let contiguous = true;
  for (const mig of migrations) {
    const sentinel = PRE_TRACKING_SENTINELS.get(mig.version);
    if (!sentinel) break;
    const expr = sentinel.startsWith('EXISTS') ? sentinel : `(${sentinel} IS NOT NULL)`;
    const res = await client.query(`SELECT ${expr} AS present`);
    if (res.rows[0]?.present && contiguous) {
      applied.set(mig.version, mig.checksum);
    } else {
      contiguous = false;
    }
  }
  if (applied.size > 0) {
    for (const [version, checksum] of applied.entries()) {
      await client.query(
        'INSERT INTO patent.schema_migrations (version, checksum) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
        [version, checksum],
      );
    }
    console.log(`Bootstrapped patent.schema_migrations with ${applied.size} existing pre-tracking migration(s).`);
  }
  return applied;
}

async function runVerifyRoles(client) {
  const sql = fs.readFileSync(VERIFY_ROLES_SQL, 'utf8');
  const roles = [
    'patent_schema',
    'patent_web',
    'patent_worker',
    'dbos_worker',
    'search_worker',
    'drafting_worker',
  ];
  let failed = false;
  for (const role of roles) {
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE ${role}`);
      const res = await client.query(sql);
      const row = res.rows[0];
      if (!row) {
        console.error(`verify-roles [${role}]: no result row`);
        failed = true;
      } else {
        const checks = Object.entries(row).filter(([k]) => k !== 'login');
        const bad = checks.filter(([, v]) => v !== true);
        if (bad.length > 0) {
          console.error(`verify-roles [${role}]: FAILED ->`, Object.fromEntries(bad));
          failed = true;
        } else {
          console.log(`verify-roles [${role}]: PASS (${checks.map(([k]) => k).join(', ')})`);
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`verify-roles [${role}]: ERROR -> ${err.message}`);
      failed = true;
    }
  }
  if (failed) {
    throw new Error('Role verification failed');
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dsn = resolveDsn(opts);
  const migrations = listMigrations();
  const safeUrl = new URL(dsn);
  safeUrl.password = safeUrl.password ? '***' : '';

  if (opts.dryRun) {
    console.log(`DRY RUN target=${safeUrl.toString()} migrations=${migrations.length}`);
    for (const mig of migrations) {
      console.log(`  ${mig.version} sha256=${mig.checksum.slice(0, 12)}`);
    }
    return;
  }

  const client = new Client({ connectionString: dsn });
  await client.connect();
  try {
    if (opts.bootstrap) {
      console.log('Running db/bootstrap-roles.sql...');
      const bootstrapSql = fs.readFileSync(BOOTSTRAP_SQL, 'utf8');
      await client.query(bootstrapSql);
    }

    const { rows: roleRows } = await client.query("SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_super");
    const isSchemaOwner = roleRows[0]?.u === 'patent_schema';
    const isSuper = Boolean(roleRows[0]?.is_super);

    if (!isSchemaOwner) {
      // Ensure the connecting admin can assume patent_schema cleanly.
      const { rows: memberRows } = await client.query(
        "SELECT pg_has_role(current_user, 'patent_schema', 'MEMBER') AS can_set",
      );
      if (!memberRows[0]?.can_set && !isSuper) {
        throw new Error(`Role "${roleRows[0]?.u}" cannot SET ROLE patent_schema`);
      }
    }

    // Track whether the target schema already exists before we touch it.
    const { rows: schemaRows } = await client.query(
      "SELECT nspname FROM pg_namespace WHERE nspname = 'patent'",
    );
    const hasPatentSchema = schemaRows.length > 0;
    const hasTrackingTable = hasPatentSchema && (
      await client.query("SELECT to_regclass('patent.schema_migrations') AS tbl")
    ).rows[0]?.tbl !== null;

    if (!hasPatentSchema) {
      // Let 001_foundation.sql create the patent schema when starting from a blank DB.
      await client.query('SET ROLE patent_schema');
    }

    // Check existing state before applying migrations so pre-tracked DBs skip cleanly.
    let applied = new Map();
    if (hasTrackingTable) {
      await client.query('SET ROLE patent_schema');
      const existing = await client.query('SELECT version, checksum FROM patent.schema_migrations');
      applied = new Map(existing.rows.map((r) => [r.version, r.checksum]));
    } else if (hasPatentSchema) {
      const hasAnyTable = (
        await client.query("SELECT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'patent') AS ok")
      ).rows[0]?.ok;
      if (hasAnyTable) {
        await ensureTrackingTable(client);
        applied = await detectPreTrackingApplied(client, migrations);
      } else {
        await client.query('SET ROLE patent_schema');
      }
    }

    let appliedCount = 0;
    for (const mig of migrations) {
      if (applied.has(mig.version)) {
        const recorded = applied.get(mig.version);
        if (recorded !== mig.checksum) {
          throw new Error(
            `Checksum mismatch for ${mig.version}: recorded=${recorded} current=${mig.checksum}`,
          );
        }
        console.log(`SKIP ${mig.version} (already applied)`);
        continue;
      }

      console.log(`APPLY ${mig.version}...`);
      const body = stripOuterTransaction(mig.sql);
      await client.query('BEGIN');
      try {
        await client.query(body);
        const nowHasTracking = (
          await client.query("SELECT to_regclass('patent.schema_migrations') AS tbl")
        ).rows[0]?.tbl !== null;
        if (!nowHasTracking) {
          await client.query(`
            CREATE TABLE IF NOT EXISTS patent.schema_migrations (
              version text PRIMARY KEY,
              checksum text NOT NULL,
              applied_at timestamptz NOT NULL DEFAULT now()
            );
            ALTER TABLE patent.schema_migrations ENABLE ROW LEVEL SECURITY;
            ALTER TABLE patent.schema_migrations FORCE ROW LEVEL SECURITY;
            DROP POLICY IF EXISTS schema_migrations_owner ON patent.schema_migrations;
            CREATE POLICY schema_migrations_owner ON patent.schema_migrations
              FOR ALL TO PUBLIC
              USING (current_user = 'patent_schema')
              WITH CHECK (current_user = 'patent_schema');
            REVOKE ALL ON TABLE patent.schema_migrations FROM PUBLIC;
            REVOKE ALL ON TABLE patent.schema_migrations
              FROM patent_web, patent_worker, dbos_worker, search_worker, drafting_worker;
          `);
        }
        await client.query(
          'INSERT INTO patent.schema_migrations (version, checksum) VALUES ($1, $2) ON CONFLICT (version) DO UPDATE SET checksum = EXCLUDED.checksum WHERE patent.schema_migrations.checksum = EXCLUDED.checksum',
          [mig.version, mig.checksum],
        );
        await client.query('COMMIT');
        appliedCount += 1;
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${mig.version} failed: ${err.message}`);
      }
    }

    await client.query('RESET ROLE');
    console.log(`Done. Applied ${appliedCount} migration(s), skipped ${migrations.length - appliedCount}.`);

    if (opts.verifyRoles) {
      await runVerifyRoles(client);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
