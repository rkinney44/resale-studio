import { asService } from "@/lib/db";
import { todayISO } from "@/lib/time";
import { appStore } from "@/server/app-store";
import { databasePart, filesPartZip, getRun, partFiles, recordPartServed } from "@/server/backup";
import { pushStream } from "../../../../../data/stream";
import { backupCaller, failure, zip } from "../../../../_lib";

export const maxDuration = 300;

// One part of a backup run, streamed as a zip while it is produced. Part 0 is the database; the rest are stored files.
// Nothing is held in memory beyond one database batch or one stored file at a time.
export async function GET(req: Request, { params }: { params: Promise<{ id: string; part: string }> }) {
  const who = await backupCaller(req);
  if (who instanceof Response) return who;
  try {
    const { id, part: raw } = await params;
    const part = /^\d{1,4}$/.test(raw) ? Number(raw) : -1;
    const run = await asService((tx) => getRun(tx, id));
    const info = run?.part_list.find((p) => p.part === part);
    if (!run || !info) return new Response("Not found", { status: 404 });
    if (run.status === "abandoned") return new Response("That backup was started too long ago. Start a new one.", { status: 409 });
    const store = appStore();
    const day = todayISO(run.started_at);
    const name = `resale-studio-backup-${day}-part-${String(part + 1).padStart(3, "0")}-of-${String(run.parts).padStart(3, "0")}-${info.kind}.zip`;
    if (info.kind === "database") {
      return zip(name, pushStream((push, drain) => asService((tx) => databasePart(tx, store, push, { runId: id, drain }))));
    }
    const files = await asService((tx) => partFiles(tx, id, part));
    if (!files || (!files.length && info.file_count > 0)) return new Response("That backup is too old to download. Start a new one.", { status: 409 });
    // the database connection is released while the (slow) file reads run, and taken again briefly to record the result
    return zip(name, pushStream(async (push, drain) => {
      const r = await filesPartZip(files, store, push, drain);
      await asService((tx) => recordPartServed(tx, id, part, r.results, r.sent));
    }));
  } catch (e) { return failure(e); }
}
