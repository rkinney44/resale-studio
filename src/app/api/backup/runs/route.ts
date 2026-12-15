import { asService } from "@/lib/db";
import { listRuns, startBackup } from "@/server/backup";
import { appStore } from "@/server/app-store";
import { backupCaller, failure, json } from "../_lib";

export const maxDuration = 300;

// GET: recent backup runs. POST: start a new run (looks at every stored file and plans the parts; downloads nothing).
export async function GET(req: Request) {
  const who = await backupCaller(req);
  if (who instanceof Response) return who;
  try { return json({ runs: await asService((tx) => listRuns(tx, 10)) }); } catch (e) { return failure(e); }
}

export async function POST(req: Request) {
  const who = await backupCaller(req);
  if (who instanceof Response) return who;
  try {
    const store = appStore();
    return json({ run: await asService((tx) => startBackup(tx, store, { userId: who.userId, via: who.via })) }, 201);
  } catch (e) { return failure(e); }
}
