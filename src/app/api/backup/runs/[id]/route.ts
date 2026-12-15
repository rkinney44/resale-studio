import { asService } from "@/lib/db";
import { getRun } from "@/server/backup";
import { backupCaller, failure, json } from "../../_lib";

// One backup run: its parts, sizes, which have been sent in full, and its checksums.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const who = await backupCaller(req);
  if (who instanceof Response) return who;
  try {
    const run = await asService(async (tx) => getRun(tx, (await params).id));
    return run ? json({ run }) : new Response("Not found", { status: 404 });
  } catch (e) { return failure(e); }
}
