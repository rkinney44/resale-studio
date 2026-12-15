import "server-only";
import { can, requireFin, type Ctx } from "@/lib/auth";
import { UserError } from "@/server/core";

/** For server actions that change money records: must be allowed to see financials AND to change them. */
export async function requireFinWrite(): Promise<Ctx> {
  const ctx = await requireFin();
  if (!can(ctx, "finance")) throw new UserError("Your account can look at the money pages but can't change them. Ask the owner if you need to.");
  return ctx;
}
