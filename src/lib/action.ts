import { UserError } from "@/server/core";

export type Result<T = void> = { ok: true; data: T } | { ok: false; error: string };

/** Wrap the body of a server action: turns expected problems into a friendly message instead of a crash. */
export async function run<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try { return { ok: true, data: await fn() }; }
  catch (e) {
    if (e instanceof UserError) return { ok: false, error: e.message };
    const digest = (e as { digest?: string })?.digest;
    if (typeof digest === "string" && digest.startsWith("NEXT_")) throw e; // redirect() and notFound() must pass through
    const code = (e as { code?: string })?.code;
    if (code === "42501") return { ok: false, error: "Your account isn't allowed to do that. Ask the owner if you need access." };
    if (code === "23505") return { ok: false, error: "That already exists." };
    if (code === "23503") return { ok: false, error: "That's still in use somewhere else, so it can't be changed yet." };
    console.error(e);
    return { ok: false, error: "Something went wrong saving that. Nothing was changed. Please try again." };
  }
}
