"use client";
import { requestUpload } from "@/lib/upload-actions";

const DIRECT_OVER = 3 * 1024 * 1024; // comfortably under the host's request limit
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const TOO_LARGE_MESSAGE = "That file is larger than 25 MB, which is the most this app can take. Take the photo with the regular camera setting, or export a smaller copy, and try again.";

export type UploadProgress = { loaded: number; total: number; attempt: number };
export type UploadOptions = { onProgress?: (p: UploadProgress) => void; attempts?: number; retryDelayMs?: number };

/** A failed upload. `retryable` is false when trying again can't help (too large, not allowed); `signedOut` when the session ended. */
export class UploadError extends Error {
  retryable: boolean; signedOut: boolean;
  constructor(message: string, o: { retryable?: boolean; signedOut?: boolean } = {}) { super(message); this.name = "UploadError"; this.retryable = o.retryable ?? true; this.signedOut = o.signedOut ?? false; }
}

type XhrResult = { status: number; text: string; headers: string };

/** One request with upload progress. fetch() cannot report how much of a body has been sent; XMLHttpRequest can. Rejects only when no answer came back. */
export function xhrSend(method: string, url: string, body: XMLHttpRequestBodyInit | null, headers: Record<string, string>, onProgress?: (loaded: number, total: number) => void, timeoutMs = 10 * 60_000): Promise<XhrResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.timeout = timeoutMs;
    if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); };
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText ?? "", headers: xhr.getAllResponseHeaders() ?? "" });
    xhr.onerror = () => reject(new Error("network"));
    xhr.ontimeout = () => reject(new Error("timeout"));
    xhr.onabort = () => reject(new Error("aborted"));
    xhr.send(body);
  });
}

/**
 * A drop-in `fetch` for the Supabase SDK that sends through XMLHttpRequest, so the SDK builds the documented request
 * (method, address, headers, body) and we still get progress. Only what the storage client uses is supported.
 */
export function xhrFetch(onProgress?: (loaded: number, total: number) => void): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? {}).forEach((v, k) => { headers[k] = v; });
    const res = await xhrSend(init?.method ?? "GET", url, (init?.body ?? null) as XMLHttpRequestBodyInit | null, headers, onProgress);
    const h = new Headers();
    for (const line of res.headers.trim().split(/[\r\n]+/)) { const i = line.indexOf(":"); if (i > 0) { try { h.append(line.slice(0, i).trim(), line.slice(i + 1).trim()); } catch { /* skip odd header */ } } }
    const noBody = res.status === 204 || res.status === 205 || res.status === 304;
    return new Response(noBody ? null : res.text, { status: res.status >= 200 && res.status <= 599 ? res.status : 500, headers: h });
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Send one file straight to private storage and return the ticket the server needs to pick it up.
 * A single upload cannot be resumed part-way, so a dropped connection sends the whole file again (up to `attempts` times here;
 * the waiting-work queue keeps trying after that). The file's bytes are never changed.
 */
export async function sendDirect(file: Blob & { name?: string }, opts: UploadOptions = {}): Promise<string> {
  if (file.size > MAX_UPLOAD_BYTES) throw new UploadError(TOO_LARGE_MESSAGE, { retryable: false });
  const attempts = opts.attempts ?? 3;
  let last: UploadError = new UploadError("The upload didn't finish. Check your connection and try again.");
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await wait((opts.retryDelayMs ?? 1500) * (attempt - 1));
    const progress = (loaded: number, total: number) => opts.onProgress?.({ loaded, total, attempt });
    try {
      // a fresh link each attempt: links are short-lived and a retry may come much later
      const t = await requestUpload({ name: file.name ?? "upload", mime: file.type, size: file.size });
      if (!t.ok) throw new UploadError(t.error, { retryable: !t.code, signedOut: t.code === "signed_out" });
      if (t.mode === "supabase") {
        // Documented path: supabase.storage.from(bucket).uploadToSignedUrl(path, token, file). The SDK builds the request; our fetch only adds progress.
        const { createClient } = await import("@supabase/supabase-js");
        const client = createClient(t.supabaseUrl, t.publishableKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }, global: { fetch: xhrFetch(progress) } });
        const { error } = await client.storage.from(t.bucket).uploadToSignedUrl(t.path, t.token, file, { contentType: t.contentType, upsert: true });
        if (error) throw new UploadError("The upload didn't finish. Check your connection and try again.");
      } else {
        const res = await xhrSend("PUT", t.url, file, t.headers, progress);
        if (res.status === 413) throw new UploadError(TOO_LARGE_MESSAGE, { retryable: false });
        if (res.status === 401) throw new UploadError("You've been signed out. Sign in again and your waiting uploads will finish.", { retryable: false, signedOut: true });
        if (res.status < 200 || res.status >= 300) throw new UploadError("The upload didn't finish. Check your connection and try again.");
      }
      opts.onProgress?.({ loaded: file.size, total: file.size, attempt });
      return t.ticket;
    } catch (e) {
      last = e instanceof UploadError ? e : new UploadError("The upload didn't finish. Check your connection and try again.");
      if (!last.retryable) throw last;
    }
  }
  throw last;
}

/**
 * Call on a FormData just before passing it to a server action. Files over 3 MB are sent straight to private storage and
 * replaced in the form by a ticket; small files are left alone, unless together they would be too much for one request,
 * in which case the biggest go direct too. Progress covers the direct uploads (the large part). Throws UploadError.
 */
export async function prepareUploads(fd: FormData, opts: UploadOptions = {}): Promise<FormData> {
  const files: { field: string; file: File }[] = [];
  for (const [field, value] of [...fd.entries()]) if (typeof value !== "string") files.push({ field, file: value });
  for (const f of files) if (f.file.size > MAX_UPLOAD_BYTES) throw new UploadError(TOO_LARGE_MESSAGE, { retryable: false });
  let inline = files.reduce((n, f) => n + f.file.size, 0);
  const direct = new Set<File>();
  for (const f of [...files].sort((a, b) => b.file.size - a.file.size)) {
    if (f.file.size > DIRECT_OVER || (inline > DIRECT_OVER && f.file.size > 64 * 1024)) { direct.add(f.file); inline -= f.file.size; }
  }
  if (!direct.size) return fd;
  const total = [...direct].reduce((n, f) => n + f.size, 0);
  let before = 0;
  for (const field of [...new Set(files.map((f) => f.field))]) {
    const all = fd.getAll(field);
    if (!all.some((v) => typeof v !== "string" && direct.has(v))) continue;
    fd.delete(field);
    for (const v of all) {
      if (typeof v === "string" || !direct.has(v)) { fd.append(field, v); continue; }
      const done = before;
      const ticket = await sendDirect(v, { ...opts, onProgress: (p) => opts.onProgress?.({ loaded: done + p.loaded, total, attempt: p.attempt }) });
      before += v.size;
      fd.append(`__ticket:${field}`, ticket);
    }
  }
  return fd;
}
