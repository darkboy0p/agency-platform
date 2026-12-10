# AVERIX TECHNOLOGIES — LuckyNodes deployment notes

This release contains the IPv4 hostname-validation fix for deployments that use a public IPv4 address as the platform host.

## Runtime requirements

- Ubuntu 24.04 (or another supported Ubuntu LTS)
- Node.js 22 LTS and npm 10+
- PostgreSQL 16
- Nginx and systemd

Do not install a second Node.js runtime if `node -v` already reports v22 and `npm -v` reports v10 or newer. The application is run in production mode by systemd; do not use `npm run dev` on the production server and do not manually start a second `npm run start` process while the systemd service is active.

## Build and run

From the application directory, after safely backing up the existing release and confirming the protected production environment file is present:

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Apply database migrations only as a deliberate release step, after a verified backup and after reviewing the migration plan:

```bash
npm run db:migrate
```

The supplied systemd unit runs the production server on `127.0.0.1:3000`. Nginx should listen on public HTTP/HTTPS and proxy to that loopback address while preserving the original Host header and setting `X-Forwarded-Proto` correctly. Keep PostgreSQL private; do not expose ports 3000 or 5432 publicly.

## Important: public IP routing is outside the application

A successful local request such as `curl http://127.0.0.1/` returning HTTP 200 proves that Nginx and the application work inside the container. It does **not** prove that the internet can reach the container.

In the reported LuckyNodes LXC environment, the guest interface had private address `10.103.188.109`, while the advertised public address was `95.167.57.41`. Nginx listened on `0.0.0.0:80`, UFW was inactive, and the local Nginx request returned HTTP 200. If external browsers still time out, LuckyNodes must verify public IPv4 assignment/routing and configure inbound TCP 80 and 443 forwarding/NAT to the container. This cannot be repaired by changing Node.js, npm, Next.js, or the project ZIP.

Keep the application bound to loopback. Do not publish the Next.js port or PostgreSQL. Ask the provider to confirm that `95.167.57.41` routes to the LXC guest `10.103.188.109` for TCP 80 and 443.

## Production service

Use the existing systemd service (`averix-web.service` on the reported VPS). Check it with:

```bash
systemctl status averix-web --no-pager
journalctl -u averix-web -n 100 --no-pager
```

Restart it after deploying a new successful build:

```bash
systemctl restart averix-web
```

Do not run `npm run start` manually while this service is active; that causes `EADDRINUSE` because port 3000 is already occupied by the production service.

## Release verification status

This archive is a source-code fix and deployment package, not a certification that all production release gates have passed. Run the checks above in the target environment. Validate database migrations, tenant isolation, backups/restores, email/object storage, and public ingress independently before onboarding real merchants.
