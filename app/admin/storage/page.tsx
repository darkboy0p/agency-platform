import { runtime } from "../../../src/web/server";
import { AdminShell } from "../../../src/web/AdminShell";
import { requirePermission } from "../../../src/web/adminSession";
import { mediaStorageStatus, type StatusReport } from "../../../src/storage/mediaMigration";
import { cutoverMediaAction, rollbackMediaAction } from "../storage-actions";

export const dynamic = "force-dynamic";
const MSG: Record<string, string> = {
  cutover: "Now serving this client's images from object storage (with automatic fallback to the database copy).", rollback: "Back to serving from the database. Nothing was deleted.",
  not_ready: "Not every image is copied and verified yet. Run the migration command for this client and try again.", busy: "A migration is running for this client. Try again when it finishes.",
  storage_off: "Image storage is switched off (MEDIA_STORAGE). Nothing to cut over to.", not_found: "Client not found.",
};

export default async function StoragePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requirePermission("storage.view");
  const sp = await searchParams;
  const { control, mgr, env } = runtime();
  const tenants = (await control.query("SELECT id, slug, business_name, status FROM tenants ORDER BY slug LIMIT 100")).rows;
  const rows: { slug: string; name: string; st: StatusReport | null }[] = [];
  for (const t of tenants) {
    let st: StatusReport | null = null;
    try { st = await mediaStorageStatus(await mgr.getPool(t.id)); } catch { st = null; }
    rows.push({ slug: t.slug, name: t.business_name, st });
  }
  const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`;
  return (
    <AdminShell>
      <h1>Image storage</h1>
      <p style={{ color: "#5b6573" }}>
        Object storage: <strong>{env.MEDIA_STORAGE === "s3" ? "on" : "off (images stay in each client's database)"}</strong>. Each client is moved separately with
        <code> npm run media:migrate -- --client &lt;slug&gt;</code>. Database copies are never deleted. &quot;Cut over&quot; only works when every image has been verified; &quot;Roll back&quot; is instant.
      </p>
      {sp.ok && <p className="notice ok">{MSG[sp.ok]} {sp.slug ? `(${sp.slug})` : ""}</p>}
      {sp.err && <p className="notice err">{MSG[sp.err] ?? "That did not work."} {sp.slug ? `(${sp.slug})` : ""}</p>}
      <div className="card">
        <table>
          <thead><tr><th>Client</th><th>Serving from</th><th>Images</th><th>Size</th><th>Verified</th><th>Not copied</th><th>Failed</th><th>Last action</th><th /></tr></thead>
          <tbody>
            {rows.map(({ slug, name, st }) => (
              <tr key={slug}>
                <td>{name} <small>({slug})</small></td>
                {st ? (
                  <>
                    <td>{st.mode === "object" ? "object storage" : "database"}</td><td>{st.total}</td><td>{kb(st.bytes)}</td>
                    <td>{st.verified}</td><td>{st.none + st.copied}</td><td>{st.failed || ""}</td>
                    <td><small>{st.lastEvents[0] ? `${st.lastEvents[0].kind} ${st.lastEvents[0].status}` : "none"}</small></td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      {st.mode === "database" && st.total > 0 && st.verified === st.total && env.MEDIA_STORAGE === "s3" && <form action={cutoverMediaAction}><input type="hidden" name="slug" value={slug} /><button type="submit">Cut over</button></form>}
                      {st.mode === "object" && <form action={rollbackMediaAction}><input type="hidden" name="slug" value={slug} /><button type="submit">Roll back</button></form>}
                    </td>
                  </>
                ) : <td colSpan={8}>Not reachable or not yet upgraded.</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </AdminShell>
  );
}
