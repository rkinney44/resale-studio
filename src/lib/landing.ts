import "server-only";
import { asService } from "@/lib/db";
import { landingFor } from "@/lib/nav";

/**
 * Where to send someone who has just signed in: their role's screen (landingFor), or Home.
 * Sign-in plumbing, so it reads the team list with the server connection; it only ever returns an address.
 */
export async function landingForEmail(email: string): Promise<string> {
  try {
    const r = await asService((tx) => tx<{ role: string }[]>`select role from profiles where lower(email) = lower(${email}) and active limit 1`);
    return landingFor(r[0]?.role);
  } catch { return "/"; }
}
