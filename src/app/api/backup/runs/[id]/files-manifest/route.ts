import { asService } from "@/lib/db";
import { todayISO } from "@/lib/time";
import { finishBackup } from "@/server/backup";
import { backupCaller, failure } from "../../../_lib";

// The finished list of every stored file in the run with its size and SHA-256, one JSON object per line.
// It exists only once every part has been sent in full, and asking for it is what marks the backup complete.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const who = await backupCaller(req);
  if (who instanceof Response) return who;
  try {
    const { id } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return new Response("Not found", { status: 404 });
    const done = await asService((tx) => finishBackup(tx, id));
    return new Response(done.text, { headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8", "Content-Disposition": `attachment; filename="resale-studio-backup-${todayISO(done.run.started_at)}-files-manifest.ndjson"`,
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Backup-Files-Manifest-Sha256": done.sha256, "X-Backup-Manifest-Sha256": done.run.manifest_sha256 ?? "",
    } });
  } catch (e) { return failure(e); }
}
