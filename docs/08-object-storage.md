# Image storage in an S3-compatible bucket (Phase 2.4)

## Architecture
```
 browser ──/media/<id>──▶ app ──▶ client's own database (always has the image)
                            └──▶ ObjectStore  ──▶ S3 adapter ──▶ Cloudflare R2 (or B2, MinIO, AWS S3, Wasabi)
```
* `src/storage/types.ts`: the only interface the app knows (`put` never overwrites, `get`, `head`, `exists`, `delete`, `list`, `putFile`, `getToFile`, `signedGetUrl`). `s3Store.ts` is the S3-compatible implementation (retries with backoff, timeouts, checksum on upload, credentials never in errors). `memoryStore.ts` is for tests.
* `src/storage/tenantStorage.ts`: **the only code that builds keys**: `tenants/<tenant id>/<public|private>/<media|documents>/<uuid>`. The tenant id comes from the server; ids must be UUIDs, so no `..`, slashes or encoded tricks get through. An object whose own label names another client is refused.
* Credentials: environment settings only (`MEDIA_S3_*`), read on the server, never sent to a browser, never in logs. The bucket is private; the only public path is `/media/<id>`, served by the app after looking the id up **inside that client's own database**.
* Private files (invoices etc., later phases) live under `private/` and are reachable only through authorised code or a short-lived signed link (1 s to 1 h).

## Database changes (tenant migration `0008_media_storage.sql`, additive)
`media` gains `sha256, storage_status (none|copied|verified|failed), storage_key, storage_sha256, storage_verified_at, storage_error`; new `media_storage` (serving mode per client, default `database`) and `media_storage_events` (report/audit of every run). Nothing is changed or removed: the `data` column, ids and `/media/<id>` URLs stay.

## How serving works
Mode `database` (default): exactly as before. Mode `object` (after cut-over): a **verified** image is read from the bucket and checked (size, content type, SHA-256); on any problem (missing, damaged, storage down, not verified) the database copy is served. A partial or failed migration therefore cannot break an image. New uploads are always saved to the database first; in object mode they are also mirrored (best effort).

## Migration procedure (one client at a time; there is no "all clients" option)
```
npm run media:migrate -- --client my-shop --status
npm run media:migrate -- --client my-shop --dry-run     # writes nothing; shows what would be copied / conflicts
npm run media:migrate -- --client my-shop               # copy + read back + verify (size, type, SHA-256); repeat after any failure: it resumes
npm run media:migrate -- --client my-shop --verify      # re-check everything again
npm run media:migrate -- --client my-shop --cutover     # refused unless every image verifies right now
npm run media:migrate -- --client my-shop --rollback    # instant, back to the database; nothing deleted
npm run media:migrate -- --client my-shop --orphans     # objects without an image record (add --delete --yes to remove them)
```
Super Admin → Image storage shows each client's state and offers Cut over / Roll back. Never overwritten: an existing identical object is adopted, a different one is reported as a conflict. Reports are stored per client (`media_storage_events`). **Database copies are never deleted in Phase 2.4**; deleting them is a separate, later, explicitly approved step.

## Configure Cloudflare R2 on your VPS (not yet tested against live R2: see "Honest status")
1. Cloudflare dashboard → **R2 Object Storage** → *Create bucket* `shoppro-media` (location hint: Asia-Pacific). Leave **public access OFF** (no `r2.dev` URL, no custom domain).
2. R2 → **Manage API tokens** → *Create API token*: permission **Object Read & Write**, scope **only the bucket `shoppro-media`**. Copy the **Access Key ID**, **Secret Access Key** (shown once) and the S3 endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.
3. On the VPS edit `/etc/shoppro/app.env` (`chmod 600`, owned by the app user) and add:
```
MEDIA_STORAGE=s3
MEDIA_S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
MEDIA_S3_REGION=auto
MEDIA_S3_BUCKET=shoppro-media
MEDIA_S3_ACCESS_KEY_ID=<access key id>
MEDIA_S3_SECRET_ACCESS_KEY=<secret access key>
MEDIA_S3_KEY_PREFIX=prod/
```
   Never use a token that also covers the backup bucket (see `09-backups.md`); the app refuses to start if the credentials are shared.
4. Restart the app. Pick **one internal test client** and run `--status`, then `--dry-run` (read-only: it lists the bucket, so a wrong endpoint/key/bucket shows up here), then the migration, `--verify`, open the client's storefront, `--cutover`, check images in the browser, and try `--rollback` once. Only then migrate real clients, one by one.
5. R2 specifics to check on first use: the adapter sends `If-None-Match: *` and always checks existence first; if R2 rejects the conditional header the adapter falls back automatically (only the check-first protection remains; there is a tiny race window if two writers use the same id, which the app never does). The AWS SDK is **pinned to 3.700.0** because newer releases changed default checksum behaviour that has caused trouble with some S3-compatible services: do not upgrade it without re-running the storage tests against R2.

## Honest status
Automated tests use a real local S3-compatible HTTP server (s3rver) and an in-memory store with failure injection. **Nothing has been run against live Cloudflare R2**: do steps 1-4 on a test client and read the dry-run/migration report before trusting it.

## Remaining risks
* Orphaned objects: deleting an image in the dashboard removes the database row (the image stops being served) but **does not delete the object** (no automatic destructive action). Use `--orphans` to list and, with `--delete --yes`, remove them.
* Database copies remain, so databases stay as large as before and backups include the images; removing the copies later requires a separate approved step and a backup/versioning plan for the bucket itself.
* Bandwidth: images are streamed through the app (cached for an hour by browsers). A CDN in front of `/media/` is a later optimisation.
* Per-client isolation in a shared bucket is enforced by code and by unguessable UUID keys, not by separate bucket permissions.
