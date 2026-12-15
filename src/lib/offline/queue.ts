// The waiting-work queue: photos, receipts and scan actions that couldn't be sent yet.
// One processor works through them in order, retrying with growing pauses. Nothing here touches the DOM, so the same
// code runs in the browser (browser.ts wires it up) and in unit tests.
//
// Rules:
// - Work is saved to the device BEFORE anything is sent, and removed only after the server confirms it.
// - A connection problem is never "final": the job keeps waiting and is retried, with pauses of up to 30 minutes.
// - A real refusal from the server (wrong file type, item not found, not allowed) is final: the job stays in the list
//   with the reason, and the original file stays retrievable, until the person removes it. Nothing is dropped silently.
// - Every attempt carries the job's idempotency key, so a retry after a lost answer cannot create a duplicate.
import { type Job, type JobStore, QueueFullError } from "./store";

export type HandlerResult =
  | { ok: true }
  /** retry: true = a passing problem (connection, server hiccup); false = the server said no, trying again won't help */
  | { ok: false; error: string; retry: boolean; signedOut?: boolean };
export type Handler = (job: Job, io: { onProgress: (loaded: number, total: number) => void }) => Promise<HandlerResult>;

export type Paused = null | "offline" | "signed_out";
export type JobView = Omit<Job, "blob" | "payload"> & { hasFile: boolean; payload: Record<string, unknown>; progress: { loaded: number; total: number } | null; stuck: boolean };
export type Snapshot = { ready: boolean; jobs: JobView[]; waiting: number; failed: number; working: string | null; paused: Paused; storageError: string | null };

export type QueueEnv = {
  store: JobStore;
  handlers: Record<string, Handler>;
  now?: () => number;
  isOnline?: () => boolean;
  /** resolves false when the person is signed out; then nothing is sent until they sign in */
  sessionOk?: () => Promise<boolean>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  random?: () => number;
  /** run one pass while holding a cross-tab lock, so two open tabs don't send the same job at once */
  lock?: (fn: () => Promise<void>) => Promise<void>;
  newId?: () => string;
};

export const STUCK_AFTER = 8;
const MAX_PAUSE = 30 * 60_000;
/** Pause before the next automatic try: 3s, 6s, 12s ... capped at 30 minutes, plus or minus 20% so retries don't line up. */
export function backoffMs(attempts: number, random = Math.random): number {
  const base = Math.min(MAX_PAUSE, 3000 * 2 ** Math.max(0, attempts - 1));
  return Math.round(base * (0.8 + random() * 0.4));
}

export type NewJob = { kind: string; payload: Record<string, unknown>; label: string; idempotencyKey?: string; blob?: Blob | null; blobName?: string | null };

export function createQueue(env: QueueEnv) {
  const now = env.now ?? (() => Date.now());
  const online = env.isOnline ?? (() => true);
  const setTimer = env.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = env.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const newId = env.newId ?? (() => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`));

  let jobs: Job[] = [];
  let ready = false, running = false, again: false | "auto" | "manual" = false, started = false;
  let paused: Paused = null, storageError: string | null = null, working: string | null = null;
  let timer: unknown = null;
  const progress = new Map<string, { loaded: number; total: number }>();
  const listeners = new Set<(s: Snapshot) => void>();
  let idleWaiters: (() => void)[] = [];
  let snap: Snapshot | null = null;

  const view = (j: Job): JobView => { const { blob, ...rest } = j; return { ...rest, hasFile: !!blob, progress: progress.get(j.id) ?? null, stuck: j.state !== "failed" && j.attempts >= STUCK_AFTER }; };
  const build = (): Snapshot => ({ ready, jobs: jobs.map(view), waiting: jobs.filter((j) => j.state !== "failed").length, failed: jobs.filter((j) => j.state === "failed").length, working, paused, storageError });
  const emit = () => { snap = build(); for (const l of listeners) l(snap); };
  const save = async (j: Job) => { j.updatedAt = now(); await env.store.put(j); };

  async function load() {
    try {
      jobs = await env.store.all();
      // the app was closed mid-upload: that job simply goes back in line (the idempotency key makes a repeat safe)
      for (const j of jobs) if (j.state === "working") { j.state = "waiting"; j.nextAt = 0; await save(j).catch(() => {}); }
      storageError = null;
    } catch (e) { jobs = []; storageError = e instanceof Error ? e.message : "Waiting work couldn't be read on this device."; }
    ready = true; emit();
  }

  function schedule() {
    if (timer !== null) { clearTimer(timer); timer = null; }
    const next = jobs.filter((j) => j.state === "waiting").map((j) => j.nextAt).sort((a, b) => a - b)[0];
    if (next === undefined || paused === "signed_out") return;
    timer = setTimer(() => { timer = null; void kick(); }, Math.max(250, next - now()));
  }

  async function pass(manual: boolean) {
    if (!online()) { paused = "offline"; emit(); return; }
    const due = () => jobs.find((j) => j.state === "waiting" && (manual || j.nextAt <= now()) && !tried.has(j.id));
    const tried = new Set<string>();
    if (!due()) { if (paused === "offline") { paused = null; emit(); } return; }
    if (env.sessionOk) {
      let ok = true;
      try { ok = await env.sessionOk(); } catch { paused = "offline"; emit(); return; } // couldn't even ask: treat as no connection
      if (!ok) { paused = "signed_out"; emit(); return; }
    }
    paused = null;
    for (let job = due(); job; job = due()) {
      tried.add(job.id);
      const handler = env.handlers[job.kind];
      if (!handler) { job.lastError = "This screen is out of date and can't finish this one. Refresh the app, then try again."; job.nextAt = now() + MAX_PAUSE; await save(job).catch(() => {}); continue; }
      job.state = "working"; working = job.id; await save(job).catch(() => {}); emit();
      let result: HandlerResult;
      try { result = await handler(job, { onProgress: (loaded, total) => { progress.set(job!.id, { loaded, total }); emit(); } }); }
      catch { result = { ok: false, retry: true, error: "No connection, or the connection dropped. It will try again by itself." }; }
      progress.delete(job.id); working = null;
      if (!jobs.includes(job)) { emit(); continue; } // removed by the person while it was being sent
      if (result.ok) {
        jobs = jobs.filter((j) => j !== job);
        await env.store.remove(job.id).catch(() => {});
      } else if (result.signedOut) {
        job.state = "waiting"; job.nextAt = 0; job.lastError = result.error; await save(job).catch(() => {});
        paused = "signed_out"; emit(); return;
      } else if (result.retry) {
        job.attempts++; job.state = "waiting"; job.lastError = result.error; job.nextAt = now() + backoffMs(job.attempts, env.random);
        await save(job).catch(() => {});
        if (!online()) { paused = "offline"; emit(); return; } // the connection went away: stop instead of failing each one in turn
      } else {
        job.attempts++; job.state = "failed"; job.lastError = result.error; await save(job).catch(() => {});
      }
      emit();
    }
  }

  /** Work through whatever is due. `manual` ("Try again now") ignores the retry pauses. Safe to call any time, from anywhere. */
  async function kick(mode: "auto" | "manual" = "auto"): Promise<void> {
    if (!ready) await load();
    if (running) { again = mode === "manual" || again === "manual" ? "manual" : "auto"; return; }
    running = true;
    try {
      let m: "auto" | "manual" = mode;
      for (;;) {
        again = false;
        const run = () => pass(m === "manual");
        if (env.lock) await env.lock(run); else await run();
        if (!again) break;
        m = again;
      }
    } finally {
      running = false; schedule(); emit();
      const w = idleWaiters; idleWaiters = []; for (const f of w) f();
    }
  }

  return {
    /** Read what's saved on the device and start working. Call once when the app opens. */
    async start() { if (started) return; started = true; await load(); void kick(); },
    kick,
    /** Resolves when the processor has stopped (everything sent, or waiting for a retry time, a connection or a sign-in). */
    idle(): Promise<void> { return running ? new Promise((r) => idleWaiters.push(r)) : Promise.resolve(); },
    /**
     * Save new work to the device, then start sending. Resolves once it is safely stored (not once it is sent).
     * Throws QueueFullError when the device has no room: the caller must tell the person, because the work is NOT saved.
     */
    async add(input: NewJob): Promise<JobView> {
      if (!ready) await load();
      const key = input.idempotencyKey ?? newId();
      const existing = jobs.find((j) => j.idempotencyKey === key);
      if (existing) return view(existing);
      const t = now();
      const job: Job = {
        id: newId(), kind: input.kind, payload: input.payload, idempotencyKey: key, label: input.label,
        blob: input.blob ?? null, blobName: input.blobName ?? (input.blob as File | undefined)?.name ?? null, blobType: input.blob?.type ?? null, bytes: input.blob?.size ?? 0,
        attempts: 0, state: "waiting", nextAt: 0, lastError: null, createdAt: t, updatedAt: t,
      };
      try { await env.store.put(job); }
      catch (e) { if (e instanceof QueueFullError) { storageError = e.message; emit(); } throw e; }
      jobs = [...jobs, job]; emit();
      void kick();
      return view(job);
    },
    /** "Retry" on one item: clears a final failure and sends it again now. */
    async retry(id: string) {
      const j = jobs.find((x) => x.id === id);
      if (!j || j.state === "working") return;
      j.state = "waiting"; j.nextAt = 0; await save(j).catch(() => {}); emit();
      await kick("manual");
    },
    /** The person chose to remove it. This is the only way work leaves the list without being sent. */
    async remove(id: string) {
      jobs = jobs.filter((j) => j.id !== id); progress.delete(id);
      await env.store.remove(id).catch(() => {}); schedule(); emit();
    },
    /** The original file for "Save to my phone". */
    file(id: string): { blob: Blob; name: string } | null {
      const j = jobs.find((x) => x.id === id);
      return j?.blob ? { blob: j.blob, name: j.blobName || `${j.label.replace(/[^A-Za-z0-9._-]+/g, "_")}` } : null;
    },
    /** The person signed back in, or the connection came back. */
    resume() { if (paused) { paused = null; emit(); } return kick(); },
    snapshot(): Snapshot { return (snap ??= build()); },
    subscribe(fn: (s: Snapshot) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    stop() { if (timer !== null) { clearTimer(timer); timer = null; } listeners.clear(); },
  };
}
export type Queue = ReturnType<typeof createQueue>;
