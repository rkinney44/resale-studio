// Stand-ins for the server actions the client code calls, used ONLY by the e2e harness pages (never by the app).
// They talk to the harness server with fetch, so a dropped connection rejects exactly like a real server action call would.

type Target =
  | { ok: true; mode: "local"; ticket: string; url: string; headers: Record<string, string> }
  | { ok: true; mode: "supabase"; ticket: string; url: string; supabaseUrl: string; publishableKey: string; bucket: string; path: string; token: string; contentType: string }
  | { ok: false; error: string; code?: "signed_out" | "too_large" | "not_allowed" };

/** stands in for src/lib/upload-actions.ts */
export async function requestUpload(f: { name: string; mime: string; size: number }): Promise<Target> {
  const res = await fetch("/harness/ticket", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(f) });
  return (await res.json()) as Target;
}

/** stands in for uploadPhoto in src/app/(app)/photo/actions.ts */
export async function uploadPhoto(form: FormData): Promise<{ ok: true; data: { id: string; needsDisplayCopy: boolean } } | { ok: false; error: string; retry: boolean; signedOut?: boolean }> {
  const res = await fetch("/harness/photo", { method: "POST", body: form });
  return res.json();
}

/** stands in for uploadReceiptAction in src/app/(app)/purchases/actions.ts */
export async function uploadReceiptAction(lotId: string | null, form: FormData): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  form.set("lotId", lotId ?? "");
  return (await fetch("/harness/receipt", { method: "POST", body: form })).json();
}

type Queued = { ok: true; message: string } | { ok: false; error: string; retry: boolean; signedOut?: boolean };
const scan = async (kind: string, a: unknown): Promise<Queued> => (await fetch(`/harness/action?kind=${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(a) })).json();
/** stand in for src/lib/offline/actions.ts */
export const queuedAssignBin = (a: { itemCode: string; binCode: string; idempotencyKey: string }) => scan("assign_bin", a);
export const queuedScanPick = (a: { code: string; idempotencyKey: string }) => scan("scan_pick", a);
export const queuedScanPack = (a: { orderId: string; code: string; idempotencyKey: string }) => scan("scan_pack", a);

// next/link and next/navigation, for neighbours that import them
export default function Link(props: { href: string; children?: unknown }) { return props.children as never; }
export const useRouter = () => ({ refresh() {}, push() {}, replace() {} });
export const usePathname = () => "/";
