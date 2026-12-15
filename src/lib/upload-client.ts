"use client";
import { requestUpload } from "@/lib/upload-actions";

const DIRECT_OVER = 3 * 1024 * 1024; // comfortably under the host's request limit

/**
 * Call on a FormData just before passing it to a server action. Files over 3 MB are sent straight to
 * private storage and replaced in the form by a ticket; small files are left alone. The file's bytes are never changed.
 */
export async function prepareUploads(fd: FormData): Promise<FormData> {
  for (const [field, value] of [...fd.entries()]) {
    if (typeof value === "string" || value.size <= DIRECT_OVER) continue;
    const all = fd.getAll(field);
    fd.delete(field);
    for (const v of all) {
      if (typeof v === "string" || v.size <= DIRECT_OVER) { fd.append(field, v); continue; }
      const t = await requestUpload({ name: v.name, mime: v.type, size: v.size });
      if (!t.ok) throw new Error(t.error);
      const res = await fetch(t.url, { method: "PUT", headers: t.headers as Record<string, string>, body: v });
      if (!res.ok) throw new Error("The upload didn't finish. Check your connection and try again.");
      fd.append(`__ticket:${field}`, t.ticket);
    }
  }
  return fd;
}
