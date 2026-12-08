#!/usr/bin/env node
/**
 * Applies prisma/sql/001_hardening.sql — everything Prisma cannot express.
 *
 * Run AFTER `prisma migrate deploy`. Idempotent enough to re-run in
 * development, but it is not a migration framework: it sends the file as one
 * simple-protocol query so DO $$ ... $$ blocks and multi-statement DDL work.
 *
 * Also sets the two application roles' passwords, which the SQL deliberately
 * creates without any — a role with a password baked into a committed file is
 * a credential in git. From APP_TENANT_PASSWORD / APP_PLATFORM_PASSWORD when
 * set; the development defaults only on a local database; otherwise untouched.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const SQL_FILE = path.join(__dirname, '..', 'prisma', 'sql', '001_hardening.sql');

async function main() {
  const url =
    process.env.MIGRATION_DATABASE_URL ||
    process.env.DIRECT_DATABASE_URL ||
    process.env.DATABASE_URL;

  if (!url) {
    console.error(
      'No database URL. Set MIGRATION_DATABASE_URL to the schema owner connection.\n' +
        'It must be the OWNER, not app_tenant: this script creates roles and policies.',
    );
    process.exit(1);
  }

  const sql = fs.readFileSync(SQL_FILE, 'utf8');
  const client = new Client({ connectionString: url });

  await client.connect();

  try {
    console.log(`Applying ${path.relative(process.cwd(), SQL_FILE)} ...`);
    await client.query(sql);

    // Passwords come from the environment so nothing sensitive lives in the
    // SQL file. With none given, the well-known development passwords are set
    // ONLY on a database on this machine. This script is run by hand against
    // real databases too, from shells where NODE_ENV is whatever it happens to
    // be — and one of these roles bypasses row-level security. A remote
    // database never gets a default password: its roles are left as they are.
    const tenantGiven = process.env.APP_TENANT_PASSWORD;
    const platformGiven = process.env.APP_PLATFORM_PASSWORD;
    if (Boolean(tenantGiven) !== Boolean(platformGiven)) {
      console.error('Set both APP_TENANT_PASSWORD and APP_PLATFORM_PASSWORD, or neither.');
      process.exit(1);
    }
    const localDev = isLocalDatabase(url) && process.env.NODE_ENV !== 'production';
    if (tenantGiven && platformGiven) {
      await client.query(`ALTER ROLE app_tenant   WITH PASSWORD '${escape(tenantGiven)}'`);
      await client.query(`ALTER ROLE app_platform WITH PASSWORD '${escape(platformGiven)}'`);
    } else if (localDev) {
      await client.query(`ALTER ROLE app_tenant   WITH PASSWORD 'app_tenant_dev'`);
      await client.query(`ALTER ROLE app_platform WITH PASSWORD 'app_platform_dev'`);
    } else {
      console.log(
        'Role passwords left unchanged: this is not a local development database and ' +
          'APP_TENANT_PASSWORD / APP_PLATFORM_PASSWORD are not set.',
      );
    }

    const { rows } = await client.query('SELECT count(*)::int AS count FROM tables_missing_rls');
    if (rows[0].count > 0) {
      const missing = await client.query(
        'SELECT table_name FROM tables_missing_rls ORDER BY table_name',
      );
      console.error(
        `\n${rows[0].count} company-owned table(s) still have no row-level security policy:`,
      );
      missing.rows.forEach((r) => console.error(`  - ${r.table_name}`));
      console.error(
        '\nAdd them to the tenant_tables array in 001_hardening.sql section 8a.\n' +
          'A company-owned table without a policy is a cross-tenant leak waiting to be found.',
      );
      process.exit(1);
    }

    console.log('Hardening applied. Every company-owned table has an RLS policy.');
  } finally {
    await client.end();
  }
}

/** A database on this machine (or a compose service named for one). */
function isLocalDatabase(url) {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return ['localhost', '127.0.0.1', '::1', 'postgres', 'db', 'host.docker.internal'].includes(
      host,
    );
  } catch {
    return false;
  }
}

/** Roles cannot be parameterised in ALTER ROLE; escape the literal instead. */
function escape(value) {
  if (!/^[\w!@#$%^&*()\-+=.]{8,128}$/.test(value)) {
    throw new Error('Role password contains characters that are not safe to inline.');
  }
  return value.replace(/'/g, "''");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
