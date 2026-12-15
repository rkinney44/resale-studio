import { requireUser } from "@/lib/auth";
import { PageHeader } from "@/components/ui";
import { ITEM_FORMATS, STICKER_FORMATS, getLabelSettings } from "@/server/labels";
import { formatOptions } from "../formats";
import { Reprint } from "./reprint";

export const metadata = { title: "Reprint a label" };

export default async function ReprintPage() {
  const ctx = await requireUser();
  const settings = await ctx.db((tx) => getLabelSettings(tx));
  return (
    <div>
      <PageHeader title="Reprint a label" back="/labels" subtitle="Scan what's left of the old label, or type the number printed on it." />
      <Reprint itemFormats={formatOptions(ITEM_FORMATS)} binFormats={formatOptions(STICKER_FORMATS)} defaults={settings} />
    </div>
  );
}
