# Production deployment runbook — AVERIX TECHNOLOGIES

This is an operator runbook for the current self-hosted PostgreSQL architecture. It is **not proof that a provider, tunnel, SMTP service, R2 bucket, or production database has been tested**. Do not onboard real merchants until every release gate below passes.

## 1. Network design and OpenPort constraints

The application listens on `127.0.0.1:3000`; it must not be exposed directly to the public network. If the LXC guest has no public IPv4, a tunnel such as OpenPort may forward the public HTTPS endpoint to this loopback listener.

Before relying on OpenPort, confirm all of the following with the provider:

- The public endpoint terminates HTTPS with a valid certificate.
- It forwards requests to the guest's `127.0.0.1:3000` (or another explicitly configured local port).
- It preserves the original HTTP `Host` header. This application uses that hostname to select the platform or merchant site.
- It overwrites, rather than blindly passes through, `X-Forwarded-Proto` and sets it to the actual client-facing scheme. The middleware uses this header to decide whether to redirect to HTTPS and emit HSTS.
- It supports stable long-running HTTP connections, WebSocket/streaming behavior if later required, adequate bandwidth, and an uptime commitment suitable for commerce.
- **For merchant custom domains:** it must route multiple customer-owned domains to the same application while preserving each original hostname and providing valid TLS for each domain (or a wildcard certificate for the configured platform root). A single generated tunnel hostname is not enough for this SaaS model.

If OpenPort cannot meet the custom-domain requirement, use it only for a private preview or platform-admin demonstration. Do not accept public merchant domains or real orders through a tunnel hostname that cannot route them correctly. Do not expose PostgreSQL or PgBouncer through the public tunnel.

## 2. Host preparation

Use a supported Ubuntu LTS guest with Node.js 22, PostgreSQL 16, `pg_dump`, `pg_restore`, `systemd`, and a dedicated unprivileged Linux account. The application account must not be root.

Example layout used by the supplied systemd units:

- Application: `/var/www/averix/agency-platform`
- Secret environment file: `/etc/averix/app.env` (owner root, group averix, mode `0640`)
- Backup temporary files: `/var/lib/averix/backup-tmp` (owner averix, mode `0700`)
- Runtime user/group: `averix:averix`

Create the account and directories, then deploy the source/build to the application directory. Keep `.env`, database dumps, logs, and backup encryption keys out of the web root and source-control repository.

```bash
sudo useradd --system --create-home --home-dir /var/lib/averix --shell /usr/sbin/nologin averix
sudo install -d -o averix -g averix -m 0750 /var/www/averix/agency-platform
sudo install -d -o averix -g averix -m 0700 /var/lib/averix/backup-tmp
sudo install -d -o root -g averix -m 0750 /etc/averix
```

Install PostgreSQL so it listens only on loopback or a private network. Do not publish port 5432. The `CONTROL_DATABASE_URL` application role and `PROVISIONER_ADMIN_URL` provisioner role must be different; the application role must not be a superuser. Keep the provisioner credentials available only to the operator and the specific provisioning/maintenance jobs that need them.

## 3. Production environment

Start from `.env.production.example`; create `/etc/averix/app.env` and fill in real values. Do not paste secrets into chat, tickets, source code, or shell command history. Use unique random keys for production and keep offline recovery copies.

Required production decisions:

- `APP_ENV=production`
- `AUTO_MIGRATE=false` — schema changes are applied as a deliberate deployment step, not opportunistically by every web process.
- `TENANT_DB_PROVIDER=self-hosted-postgres`
- `CONTROL_DATABASE_URL` uses the restricted application login.
- `PROVISIONER_ADMIN_URL` uses a separate non-superuser provisioning login with only the privileges required to create roles/databases.
- `SECRETS_MASTER_KEY` is 32 random bytes, base64 encoded, unique to production.
- `PLATFORM_HOSTS` lists the exact platform/admin hostnames.
- `PUBLIC_BASE_URL` is the canonical HTTPS platform URL if transactional email is enabled.
- `EMAIL_PROVIDER=none` until SMTP/Resend is configured and live-tested.
- `BACKUP_STORAGE=s3` with a separate private bucket, separate credentials, and a separate 32-byte `BACKUP_ENCRYPTION_KEY` before real data is accepted.
- `MEDIA_STORAGE=s3` with a separate media bucket/credentials if customer-uploaded media is to live outside PostgreSQL.

Set permissions after creating the file:

```bash
sudo chown root:averix /etc/averix/app.env
sudo chmod 0640 /etc/averix/app.env
sudo ln -sfn /etc/averix/app.env /var/www/averix/agency-platform/.env
```

The `.env` symlink lets Next.js and local maintenance scripts read the same protected file. The package scripts use Node 22's `--env-file-if-exists=.env`, so they also work when systemd injects the environment and no local file exists. Do not copy secrets into a second, independently edited `.env` file.

Never use the development/demo `.env` values in production. Never run `tenant:provision-demo` or `reset:all-storefronts` against production.

## 4. Build and migrate

Run commands from `/var/www/averix/agency-platform` as the deployment operator. Keep the exact release artifact and a rollback copy of the previous release.

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run db:migrate
npm run doctor
```

`npm run db:migrate` must complete successfully for the control database and every existing tenant database. Resolve every reported failure before starting the new app release. The production service has `AUTO_MIGRATE=false` so the web process does not silently apply schema changes at startup.

Do not assume that a successful `npm run build` proves the app is production-safe. The database migration tests, browser journeys, external service checks and restore drill are separate release gates.

## 5. Install and start systemd services

The supplied units intentionally use the historical `shoppro-*` unit filenames so the existing backup/email documentation commands remain compatible. They run as the unprivileged `averix` account.

```bash
sudo install -d -o averix -g averix -m 0750 /var/www/averix/agency-platform/.next/cache
sudo cp deploy/systemd/shoppro-*.service deploy/systemd/shoppro-*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now shoppro-app.service
sudo systemctl enable --now shoppro-email.timer shoppro-backup.timer shoppro-backup-verify.timer shoppro-subscriptions.timer
```

Set the guest's timezone to `Asia/Dhaka` if the schedule should follow Bangladesh time:

```bash
sudo timedatectl set-timezone Asia/Dhaka
```

Check status and logs:

```bash
systemctl status shoppro-app.service
systemctl list-timers --all 'shoppro-*'
journalctl -u shoppro-app.service -n 100 --no-pager
journalctl -u shoppro-email.service -n 100 --no-pager
```

The app service binds only to loopback. Configure OpenPort to forward the intended public HTTPS endpoint to `127.0.0.1:3000`. Do not open port 3000, 5432, or any tenant database port in a public firewall. If OpenPort's public edge does not enforce HTTPS and correctly sanitize forwarded headers, stop here and use a properly configured HTTPS reverse proxy instead.

## 6. First-run verification

From the guest:

```bash
curl -fsS http://127.0.0.1:3000/api/health
curl -fsSI http://127.0.0.1:3000/
npm run doctor
```

Then test through the actual public HTTPS endpoint:

- Platform homepage and `/admin` login load on the exact hostname in `PLATFORM_HOSTS`.
- A verified test tenant hostname resolves to the correct tenant, not another tenant.
- HTTP redirects to HTTPS at the public edge; HTTPS responses include HSTS.
- The public request's original `Host` reaches Next.js unchanged.
- Email verification and password reset reach a mailbox you control; provider acceptance alone is not inbox delivery.
- A fresh backup, checksum verification, and restore-test all pass.
- A restart/reboot does not lose the tunnel, app process, timers, or database.

`/api/health` currently checks the control database only. It does not prove every tenant database, email provider, object store, or backup system is healthy. `npm run doctor` checks more of those dependencies.

## 7. Rollback and recovery

Before each release, preserve the previous application artifact and verify that backups are current and restorable. If the new app fails, stop it, restore the previous code artifact, and only reverse database migrations if a tested, explicit rollback procedure exists. Do not manually delete or rename tenant databases to make a release work. Follow `docs/09-backups.md` for restore procedures and keep both encryption keys offline.

## 8. Production release gate — currently outstanding

Do not mark this system production-ready until all items have evidence:

- [ ] `npm ci`, `npm run typecheck`, `npm test`, and `npm run build` pass on the exact release artifact.
- [ ] Control and tenant migrations 0013/0014 pass against fresh and upgraded PostgreSQL 16 databases.
- [ ] Restricted application/provisioner/tenant database roles are independently verified; metadata visibility and control-plane privilege hardening are resolved or formally accepted after review.
- [ ] OpenPort (or the chosen edge) passes HTTPS, Host preservation, forwarded-header sanitization, stability, and custom-domain routing tests.
- [ ] Real SMTP/Resend delivery and webhook behavior are tested with controlled mailboxes.
- [ ] Real object-storage upload/download and backup upload/verify/restore-test pass against the selected provider.
- [ ] Browser E2E covers customer registration/verification/recovery, merchant login, tenant isolation, checkout/order flow, admin RBAC, and domain verification.
- [ ] Independent security review, rate-limit/abuse review, CSRF review, and load testing are complete.
- [ ] Monitoring, alerting, incident contacts, retention, and a tested disaster-recovery procedure are in place.

This project has not been independently penetration-tested or load-tested. The current source status and known limitations remain documented in `PROJECT_STATUS.md` and `docs/13-security.md`.
