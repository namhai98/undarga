#!/usr/bin/env node
/**
 * Proves that 001_hardening.sql actually took effect on a database.
 *
 * Read-only. Run after `prisma migrate deploy` + `apply-hardening.js`; CI runs
 * it against an empty database so a deploy that skipped the hardening step —
 * or a migration that quietly dropped one of its objects — fails the build
 * instead of shipping without its guarantees. Checks:
 *
 *   1. The two exclusion constraints that make double booking impossible
 *      exist, are EXCLUDE constraints and are validated.
 *   2. Every table with a `company_id` column has row-level security enabled
 *      AND forced, and at least one policy. (Independent of the
 *      `tables_missing_rls` view the hardening script uses, so the two cross-check.)
 *   3. The platform-only tables refuse tenant connections.
 *   4. The tenant role cannot bypass RLS; neither application role is a superuser.
 *   5. No view lets the tenant role read as the view's owner.
 *   6. The audit log has partitions for this month and the next two.
 *
 * Exits 1 listing every failure; prints a one-line summary on success.
 */
const { Client } = require('pg');

const EXCLUSION_CONSTRAINTS = [
  ['appointment_item', 'appointment_item_employee_no_overlap'],
  ['appointment_resource', 'appointment_resource_no_overlap'],
];

const PLATFORM_ONLY_TABLES = [
  'platform_user',
  'platform_session',
  'user_session',
  'user_token',
  'payment_webhook_event',
];

const APP_ROLES = ['app_tenant', 'app_platform'];

/**
 * Global identity tables a tenant connection may read ONLY these columns of.
 * Anything else — password hashes, MFA secrets, lockout state, and any column
 * added later and not listed here — must be unreadable to app_tenant.
 */
const TENANT_READABLE_COLUMNS = {
  user_account: [
    'id', 'email', 'full_name', 'phone', 'locale', 'status', 'email_verified_at',
    'created_at', 'updated_at', 'deleted_at',
  ],
  customer_identity: [
    'id', 'email', 'phone', 'full_name', 'locale', 'status', 'email_verified_at',
    'phone_verified_at', 'created_at', 'updated_at',
  ],
};

async function main() {
  const url =
    process.env.MIGRATION_DATABASE_URL ||
    process.env.DIRECT_DATABASE_URL ||
    process.env.DATABASE_URL;
  if (!url) {
    console.error('No database URL. Set MIGRATION_DATABASE_URL.');
    process.exit(1);
  }

  const client = new Client({ connectionString: url });
  await client.connect();
  const failures = [];

  try {
    // 1. Exclusion constraints.
    for (const [table, name] of EXCLUSION_CONSTRAINTS) {
      const { rows } = await client.query(
        `SELECT c.contype, c.convalidated
           FROM pg_constraint c
           JOIN pg_class t ON t.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = 'public' AND t.relname = $1 AND c.conname = $2`,
        [table, name],
      );
      if (rows.length === 0) failures.push(`missing exclusion constraint ${table}.${name}`);
      else if (rows[0].contype !== 'x')
        failures.push(`${table}.${name} is not an EXCLUDE constraint`);
      else if (!rows[0].convalidated) failures.push(`${table}.${name} is not validated`);
    }

    // 2. Row-level security on every company-owned table.
    const tenant = await client.query(
      `SELECT t.relname AS table_name,
              t.relrowsecurity AS enabled,
              t.relforcerowsecurity AS forced,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = t.oid) AS policies
         FROM pg_class t
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relkind IN ('r', 'p')
          AND NOT t.relispartition
          AND EXISTS (SELECT 1 FROM pg_attribute a
                       WHERE a.attrelid = t.oid AND a.attname = 'company_id'
                         AND NOT a.attisdropped)
        ORDER BY t.relname`,
    );
    if (tenant.rows.length === 0) failures.push('no table with a company_id column found');
    for (const r of tenant.rows) {
      if (!r.enabled) failures.push(`${r.table_name}: row-level security not enabled`);
      if (!r.forced) failures.push(`${r.table_name}: row-level security not forced`);
      if (r.policies === 0) failures.push(`${r.table_name}: no row-level security policy`);
    }

    // 3. Platform-only tables: RLS forced, and no policy lets a tenant in.
    for (const table of PLATFORM_ONLY_TABLES) {
      const { rows } = await client.query(
        `SELECT t.relforcerowsecurity AS forced,
                bool_and(pg_get_expr(p.polqual, p.polrelid) = 'false') AS deny_only,
                count(p.oid)::int AS policies
           FROM pg_class t
           JOIN pg_namespace n ON n.oid = t.relnamespace
           LEFT JOIN pg_policy p ON p.polrelid = t.oid
          WHERE n.nspname = 'public' AND t.relname = $1
          GROUP BY t.relforcerowsecurity`,
        [table],
      );
      if (rows.length === 0) failures.push(`missing platform table ${table}`);
      else if (!rows[0].forced || rows[0].policies === 0 || !rows[0].deny_only) {
        failures.push(`${table}: not closed to tenant connections`);
      }
    }

    // 4. The tenant role is bound by RLS. app_platform is BYPASSRLS by design
    //    (platform module, webhooks, worker claims) but must not be a superuser.
    const roles = await client.query(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = ANY($1)`,
      [APP_ROLES],
    );
    for (const role of APP_ROLES) {
      const r = roles.rows.find((x) => x.rolname === role);
      if (!r) failures.push(`missing role ${role}`);
      else if (r.rolsuper) failures.push(`role ${role} is a superuser`);
      else if (role === 'app_tenant' && r.rolbypassrls) {
        failures.push('role app_tenant can bypass row-level security');
      }
    }

    // 5. No view hands the tenant role another company's rows. A view without
    //    security_invoker reads as its owner, which skips row-level security.
    const views = await client.query(
      `SELECT c.relname AS view_name
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('v', 'm')
          AND c.relname <> 'tables_missing_rls'
          AND has_table_privilege('app_tenant', c.oid, 'SELECT')
          AND NOT COALESCE(
                (SELECT option_value = 'true'
                   FROM pg_options_to_table(c.reloptions)
                  WHERE option_name = 'security_invoker'),
                false)`,
    );
    for (const row of views.rows) {
      failures.push(`view ${row.view_name} is readable by app_tenant without security_invoker`);
    }

    // 6. The audit log has somewhere to put next month's rows. A row for a
    //    month without a partition is rejected, and the audit writer does not
    //    fail the request it is recording — the trail just stops.
    const partitions = await client.query(
      `SELECT m::date AS month
         FROM generate_series(date_trunc('month', CURRENT_DATE),
                              date_trunc('month', CURRENT_DATE) + interval '2 months',
                              interval '1 month') AS m
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_class c
            JOIN pg_inherits i ON i.inhrelid = c.oid
            JOIN pg_class p ON p.oid = i.inhparent AND p.relname = 'audit_log'
           WHERE c.relname = 'audit_log_' || to_char(m, 'YYYY_MM'))`,
    );
    for (const row of partitions.rows) {
      failures.push(
        `audit_log has no partition for ${new Date(row.month).toISOString().slice(0, 7)}`,
      );
    }

    // 7. Least privilege on the global identity tables: app_tenant holds no
    //    table-level privilege, cannot write, and can SELECT only the listed
    //    columns. A column added to the model later is closed by default; this
    //    fails if someone opens one (or the blanket grant comes back).
    for (const [table, allowed] of Object.entries(TENANT_READABLE_COLUMNS)) {
      const table_privs = await client.query(
        `SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS p
          WHERE has_table_privilege('app_tenant', $1, p)`,
        [table],
      );
      for (const row of table_privs.rows) {
        failures.push(`app_tenant holds table-level ${row.p} on ${table}`);
      }
      const columns = await client.query(
        `SELECT a.attname AS name,
                has_column_privilege('app_tenant', a.attrelid, a.attnum, 'SELECT') AS can_select,
                has_column_privilege('app_tenant', a.attrelid, a.attnum, 'INSERT')
                  OR has_column_privilege('app_tenant', a.attrelid, a.attnum, 'UPDATE') AS can_write
           FROM pg_attribute a
          WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped`,
        [table],
      );
      for (const column of columns.rows) {
        if (column.can_write) failures.push(`app_tenant can write ${table}.${column.name}`);
        if (column.can_select && !allowed.includes(column.name)) {
          failures.push(`app_tenant can read ${table}.${column.name}`);
        }
        if (!column.can_select && allowed.includes(column.name)) {
          failures.push(`app_tenant cannot read ${table}.${column.name}, which the app displays`);
        }
      }
    }

    if (failures.length > 0) {
      console.error(`Hardening verification FAILED (${failures.length}):`);
      failures.forEach((f) => console.error(`  - ${f}`));
      process.exit(1);
    }
    console.log(
      `Hardening verified: ${EXCLUSION_CONSTRAINTS.length} exclusion constraints, ` +
        `RLS forced with policies on ${tenant.rows.length} company-owned tables, ` +
        `${PLATFORM_ONLY_TABLES.length} platform tables closed, credential columns closed to ` +
        `app_tenant, app_tenant bound by RLS.`,
    );
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
