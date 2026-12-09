# Phase 2.7 — Domain ownership and platform addresses

## Existing behavior retained
TXT ownership proof using `_agency-verify`, DNS resolver checks, the verified-host resolver, tenant-active gate, and the Super Admin domains list remain the foundation. A tenant is resolved only from the request Host after a matching verified domain record is found in the control plane.

## New behavior
- Domain states include `pending`, `verified`, `suspended`, `failed`, and `removed`. A suspended domain is not returned by the resolver, and therefore stops serving immediately.
- An administrator suspension requires a non-empty reason and writes `domain.suspended` to the audit log. Only an administrator can reactivate it. A tenant owner cannot DNS-recheck, promote, remove, or re-add a suspended domain.
- Pending claims are deliberately non-unique. They do not reserve a name. A partial unique index on the canonical ownership key reserves the name only for `verified` or `suspended` rows. `www.example.com` and `example.com` share the same ownership key. Concurrent successful proofs therefore have one database-enforced winner.
- Hostname validation rejects schemes, paths, credentials, underscores, `@`, control characters, malformed labels, non-letter/non-punycode TLDs, and `--` outside the `xn--` punycode prefix.
- `PLATFORM_ROOT_DOMAIN` optionally assigns `<tenant-slug>.<root-domain>` as a verified `platform` address at client creation. Merchant claims under that root are refused. Platform addresses cannot be removed by merchants; an administrator with `domains.manage` can remove them.
- The development verification shortcut updates only `pending` rows.
- Admin domains page supports Suspend (reason required), Reactivate and Remove for `domains.manage`. Merchant domain page labels Verified, Waiting for DNS, Suspended and Platform address; platform addresses cannot be removed by the merchant.

## Migration and configuration
Migration `0013_admin_roles_domains_security.sql` drops the old unconditional hostname uniqueness constraint, adds the suspension/platform fields and creates the canonical partial unique index. Set `PLATFORM_ROOT_DOMAIN` to a lowercase valid hostname if managed subdomains are wanted. Do not set it until the DNS and routing for that root are configured manually.

Upgrade note: if an existing database already has two verified/suspended rows that collapse to the same apex/`www` ownership key, the unique-index creation will fail safely. Resolve the duplicate ownership manually before retrying the migration; this migration does not silently delete or transfer a domain.

## Findings and fixes
- Before 2.7, a pending claim was protected by unconditional hostname uniqueness and could squat on a name. Pending claims no longer reserve it.
- Before 2.7, there was no domain-level suspension state. Suspended domains now leave the resolver immediately and cannot be reactivated by merchant DNS checks.
- Before 2.7, `www` and apex were treated as different unique names. The canonical ownership function/index now treats them as one website.
- Before 2.7, hostname parsing accepted weak label patterns. Validation is stricter and shared by host resolution and domain input.

## Remaining risks / not claimed
- DNS ownership and routing have not been exercised against real public DNS in this delivery.
- `PLATFORM_ROOT_DOMAIN` does not create DNS records, certificates, proxy routes or wildcard DNS. The operator must configure those separately.
- Domain suspension is enforced by the shared app resolver. Any external reverse proxy/CDN cache must also be purged or configured not to serve cached tenant content.
- Existing apex/`www` duplicate ownership must be reconciled before upgrade; the migration intentionally fails rather than choose a winner.
