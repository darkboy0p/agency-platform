# AVERIX clean-slate storefront reset — v0.29.0

This release adds an explicit operator command for the approved destructive reset. It does not run automatically during build, migration, startup, or deployment.

## What the reset removes

- Every registered tenant PostgreSQL database and its dedicated database role, using the configured tenant provider.
- Every registered tenant row, domain, provisioning job, billing record, invoice, payment, subscription, purchase request and customer account.
- All other public control-plane operational tables, including customer sessions, staff/admin sessions, email queue/tokens, login attempts, backup catalog, and audit log.
- All objects under `tenants/` in the configured media bucket.
- All objects under `control/` and `tenants/` in the configured backup bucket.

## What remains

- Platform administrator accounts (`platform_admins`); existing administrator passwords remain unchanged.
- Package and package-feature definitions.
- Global platform settings and subscription plan/settings definitions.
- `schema_migrations` and the database schema itself.

All customer accounts are removed and must register again. Existing platform admins can still sign in. Storefronts must be purchased/provisioned again under the new customer account system.

## Before running

1. Stop the web app, email worker, subscription worker and any scheduled jobs. Do not let requests or background jobs run during reset.
2. Take an offline export first if any possibility of recovery is required. This command deletes tenant backups too.
3. Ensure `.env` points at the intended control DB, provisioner, media bucket and backup bucket. `BACKUP_STORAGE=s3` is required so encrypted backup objects can be removed. For a complete object reset, use the same R2 bucket credentials and key prefixes that held the old data.
4. If `MEDIA_STORAGE` is not `s3`, set `AVERIX_RESET_MEDIA_BUCKET_CHECKED=YES` only after confirming that no old external media bucket needs cleanup (or restore the original R2 settings instead).
5. Confirm the provisioner is `local-postgres` or `self-hosted-postgres`. Managed providers are not supported by this reset command.
6. Check the printed target database name before proceeding.

## Command

From the project directory, set these variables in the shell for the one command/session:

```bash
AVERIX_RESET_CONFIRMATION=DELETE_ALL_AVERIX_STOREFRONTS_AND_TENANT_DATABASES
AVERIX_RESET_EXPECTED_CONTROL_DB=your_exact_control_database_name
# Only if MEDIA_STORAGE is not s3 and you verified there is no old external media bucket:
AVERIX_RESET_MEDIA_BUCKET_CHECKED=YES
```

For production, additionally set:

```bash
AVERIX_RESET_ALLOW_PRODUCTION=YES
```

Then run:

```bash
npm run reset:all-storefronts
```

The script refuses to run without the exact confirmation string and exact expected control DB name. Production also requires the separate production confirmation. It requires the backup bucket to be configured and refuses if the media-bucket status has not been explicitly checked. Storage deletion is scoped to `tenants/` in the media bucket and `control/` plus `tenants/` in the backup bucket. A storage prefix containing more than 100,000 objects causes a stop rather than a partial unbounded listing.

## Limits

- External DNS records and registrar settings are not deleted; remove old A/CNAME records separately.
- Databases not registered in `tenant_databases` are not guessed or dropped. Inspect any orphan databases manually.
- If old media or backup buckets/prefixes differ from the current `.env`, configure the original values before running; otherwise those old external objects cannot be reached.
- This command has not been run against the user's live server. It is source code only until the operator executes it with the correct server credentials.
