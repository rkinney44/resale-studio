import { requireAdmin } from "@/lib/auth";
import { Button, Card, PageHeader } from "@/components/ui";
import { DEFAULT_MINUTES, getMinutes, MINUTE_LABEL, type Minutes } from "@/server/tasks";
import { ActionForm } from "../../_home/action-form";
import { saveMinutesAction } from "../actions";

export const metadata = { title: "Minutes per to-do" };

/** How long each kind of to-do usually takes her. These only shape time estimates and what fits in a work session; nothing is timed or scored. */
export default async function MinutesPage() {
  const ctx = await requireAdmin();
  const minutes = await ctx.db((tx) => getMinutes(tx));
  const keys = Object.keys(DEFAULT_MINUTES) as (keyof Minutes)[];
  return (
    <div>
      <PageHeader title="Minutes per to-do" subtitle="Roughly how long each kind of thing takes you. It's only used to estimate time and to fit a work session to the time you have." back="/work" />
      <ActionForm action={saveMinutesAction}>
        <Card>
          <ul className="divide-y divide-taupe-soft/70">
            {keys.map((k) => (
              <li key={k} className="flex min-h-14 items-center justify-between gap-3 py-2">
                <label htmlFor={`min-${k}`} className="min-w-0 flex-1">
                  <span className="block">{MINUTE_LABEL[k]}</span>
                  <span className="block text-sm text-taupe-deep">Starts at {DEFAULT_MINUTES[k]} min{minutes[k] !== DEFAULT_MINUTES[k] ? " · changed" : ""}</span>
                </label>
                <span className="flex shrink-0 items-center gap-2">
                  <input id={`min-${k}`} name={k} defaultValue={minutes[k]} inputMode="numeric" pattern="[0-9]*" maxLength={3}
                    className="h-12 w-20 rounded-2xl border border-taupe-soft bg-paper px-3 text-center text-lg tabular-nums focus:border-sage-deep focus:outline-none" />
                  <span className="text-sm text-charcoal-soft">min</span>
                </span>
              </li>
            ))}
          </ul>
        </Card>
        <div className="sticky bottom-[calc(env(safe-area-inset-bottom)+4.5rem)] z-10 mt-4 flex flex-wrap gap-2 rounded-2xl bg-ivory/95 py-2 sm:static sm:bg-transparent">
          <Button type="submit" name="op" value="save" size="lg" className="flex-1 sm:flex-none">Save</Button>
          <Button type="submit" name="op" value="reset" variant="ghost" size="lg">Use the starting minutes</Button>
        </div>
      </ActionForm>
      <p className="mt-3 text-sm text-taupe-deep">Whole minutes, 1 to 240. Orders count this once per item, up to four items.</p>
    </div>
  );
}
