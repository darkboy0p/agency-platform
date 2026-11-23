# Encrypted backups (Phase 2.5)

## What is backed up, where, how
* **Every database separately**: the control database and each client's database (`pg_dump` custom format, owners/grants left out so it restores anywhere). A client is dumped with **its own restricted login**; no superuser is used for backups. Each dump is taken inside one consistent snapshot, and the exact row count of every table is recorded from that same snapshot.
* **Encrypted on the server before upload** (AES-256-GCM, 1 MiB chunks, per-file derived key, any change/truncation/reordering is detected). The plaintext dump is written only to a private temporary folder and deleted straight after encryption (also on failure).
* **Uploaded to the BACKUP bucket**: a different bucket, different API token and different encryption key from image storage (the app refuses to start otherwise). Layout: `control/YYYY/MM/<stamp>-<run>.dump.enc` and `tenants/<client>/YYYY/MM/...`, each with a `.manifest.json` (sizes, SHA-256 of the plaintext and the encrypted file, key id, row counts; no secrets).
* **Catalogue** in the control database (`backup_runs`, `backup_items`, migration `0011`): what exists, its checks, restore tests, pruning.

## Verification (four levels)
1. **Upload check**: size and checksum of the uploaded object must equal what was sent.
2. `backup verify`: downloads the newest backup of every source, checks the file checksum, decrypts it, checks the decrypted checksum against the one taken at backup time, and has PostgreSQL read its table of contents.
3. `backup restore-test`: restores into a throw-away database, compares **every table's row count** with the snapshot, then drops it.
4. Disaster-recovery drill (below), automated in the tests.
**A backup counts as reliable only after level 3 has passed for it.** `npm run doctor` reports sources without a backup in 36 h or without a restore test in 10 days.

## Commands
```
npm run backup -- run [--only my-shop|control]
npm run backup -- verify [label]
npm run backup -- restore-test [label]         # needs PROVISIONER_ADMIN_URL
npm run backup -- restore <label> restore_x    # into a NEW database; refuses existing, live-looking or non-restore_ names
npm run backup -- prune [--dry-run]
npm run backup -- status
```
## Retention
Per source: the newest backup of each of the last **7 days**, **4 weeks** and **6 months** (configurable: `BACKUP_KEEP_DAILY/WEEKLY/MONTHLY`), plus always the newest 3 and the newest **verified** one, whatever their age. Pruning removes the object and manifest together and records the item as `pruned`; the daily service prunes only after a successful backup run.

## Configure Cloudflare R2 for backups (not yet tested against live R2)
1. R2 → *Create bucket* `shoppro-backups`, **public access off**. (Optionally add a bucket lock / retention rule of 7+ days so a stolen token cannot erase recent backups at once.)
2. R2 → *Manage API tokens* → create a **second** token, **Object Read & Write, only bucket `shoppro-backups`**. It must not be the image token.
3. Create the encryption key on the VPS: `openssl rand -base64 32`. **Make an offline copy now** (password manager + printed copy in a safe place). Without this key no backup can be read; it cannot be recovered. It must differ from `SECRETS_MASTER_KEY`, which you also must keep an offline copy of (without it the stored client connection strings in the control backup cannot be decrypted).
4. Add to `/etc/shoppro/app.env` (`chmod 600`):
```
BACKUP_STORAGE=s3
BACKUP_S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
BACKUP_S3_REGION=auto
BACKUP_S3_BUCKET=shoppro-backups
BACKUP_S3_ACCESS_KEY_ID=<backup token id>
BACKUP_S3_SECRET_ACCESS_KEY=<backup token secret>
BACKUP_S3_KEY_PREFIX=prod/
BACKUP_ENCRYPTION_KEY=<output of openssl rand -base64 32>
BACKUP_ENCRYPTION_KEY_ID=k1
```
5. `sudo mkdir -p /var/lib/shoppro/backup-tmp && sudo chown shoppro: /var/lib/shoppro/backup-tmp && sudo chmod 700 /var/lib/shoppro/backup-tmp` (needs free space of about the size of your largest database, twice).
6. First manual cycle: `npm run backup -- run`, `npm run backup -- verify`, `npm run backup -- restore-test`. Read the output; fix anything that says FAILED.
7. Install the timers: `sudo cp deploy/systemd/shoppro-*.service deploy/systemd/shoppro-*.timer /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now shoppro-backup.timer shoppro-backup-verify.timer shoppro-subscriptions.timer` (daily backup 02:30 Dhaka, weekly restore test Sunday 04:30, daily subscription run 06:00).
8. **Key rotation**: set a new `BACKUP_ENCRYPTION_KEY` with a new `..._KEY_ID` and put the old one in `BACKUP_ENCRYPTION_OLD_KEYS="k1:<old key>"`; old backups stay readable.

## Disaster recovery for one client (tested)
1. In Super Admin suspend the client (stops writes).
2. `npm run backup -- restore my-shop restore_my_shop_20261122`
3. As the provisioner (psql): terminate connections to the damaged database; `ALTER DATABASE tenant_… RENAME TO tenant_…_lost;` then `ALTER DATABASE restore_my_shop_20261122 RENAME TO tenant_…;`
4. `npm run tenants:isolate -- --client my-shop --repair` (hands the restored objects to the client's own login and checks it)
5. Reactivate the client; check the storefront and dashboard; keep the `_lost` database until you are sure, then drop it by hand.
Control database lost: restore it with `restore control restore_control_new`, point `CONTROL_DATABASE_URL` at it (same `SECRETS_MASTER_KEY`), then restore clients as above.

## Honest status and remaining risks
* Tested with real `pg_dump`/`pg_restore`, real PostgreSQL and a real local S3-compatible server; **not against live Cloudflare R2**.
* The **image bucket is not backed up** by this. While database copies of images exist (Phase 2.4) they are inside the client dumps. Before database copies are ever removed, the image bucket needs its own protection (versioning/second copy).
* The backup token can delete (pruning needs it). A bucket lock/retention rule on R2 limits the damage of a stolen token. Backups run on the same VPS as the data, so a total VPS loss is survivable only because the copies are off-server.
* Lose the encryption key and the backups are unreadable; lose `SECRETS_MASTER_KEY` and clients' stored connection strings in the control backup cannot be read. Keep both offline.
* The daily window: backups started 02:30 Dhaka run at low priority; a very large client database could lengthen it. Watch `backup status` ages.
* Restoring a client into service is a documented manual procedure (tested), not a one-click action.
