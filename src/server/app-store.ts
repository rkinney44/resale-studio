// The app's own file storage as a backup store. Built on src/lib/storage.ts (one implementation of listing, reading,
// writing and removing for both storage modes, and the Supabase secret key read through src/lib/env.ts).
// Kept apart from src/server/backup.ts on purpose: storage.ts is server-only, and backup.ts is also loaded by the
// command-line tools in tools/backup, which run outside Next.js and bring their own store (localStore / supabaseStore).
import { deleteFile, getFile, listFiles, putFile } from "@/lib/storage";
import { env } from "@/lib/env";
import { UserError } from "@/server/core";
import type { BackupStore } from "@/server/backup";

export function appStore(): BackupStore {
  if (env.storageMode !== "local" && (!env.supabaseUrl || !env.supabaseSecretKey))
    throw new UserError("File storage isn't set up on this site yet, so a full backup can't be made.");
  return {
    kind: env.storageMode === "local" ? "local" : "supabase",
    describe: env.storageMode === "local" ? `folder ${env.localStorageDir}` : `Supabase bucket "${env.storageBucket}"`,
    list: (prefix = "") => listFiles(prefix),
    read: async (p) => new Uint8Array(await getFile(p)),
    write: async (p, data, mime) => { await putFile(p, data, mime ?? "application/octet-stream", { upsert: true }); },
    remove: async (paths) => { for (const p of paths) await deleteFile(p); },
  };
}
