import { UserError } from "@/server/core";
import { getLabelJob, loadJobLabels } from "@/server/labels";
import { failure, pdfResponse, signedIn } from "../_lib";

// One part of a print job as a PDF. ?job=<job id>&part=N. A job is the exact list of labels chosen on the Labels
// screen, frozen when "Get these ready" was tapped, so the file can't pick up anything added since.
// Opening it records nothing: the job page asks "Did these print?" afterwards.
export async function GET(req: Request) {
  const ctx = await signedIn();
  if (ctx instanceof Response) return ctx;
  try {
    const url = new URL(req.url);
    const part = Number(url.searchParams.get("part") ?? "1");
    if (!Number.isInteger(part) || part < 1) throw new UserError("That part number isn't right. Go back and pick a part.");
    const { job, labels, p } = await ctx.db(async (tx) => {
      const job = await getLabelJob(tx, url.searchParams.get("job") ?? "");
      if (!job) throw new UserError("That print job wasn't found. Go back and choose the labels again.");
      const r = await loadJobLabels(tx, job, part);
      return { job, labels: r.labels, p: r.part };
    });
    if (!labels.length) throw new UserError("Those items aren't in the system any more, so there's nothing to print.");
    const name = `${job.kind === "location" ? "bin" : job.kind === "lot" ? "purchase" : job.kind}-labels${p.of > 1 ? `-part-${p.part}-of-${p.of}` : ""}`;
    return await pdfResponse(labels, { format: job.format, symbology: job.symbology }, name, { "X-Label-Part": `${p.part}/${p.of}`, "X-Label-Job": job.id });
  } catch (e) { return failure(e); }
}
