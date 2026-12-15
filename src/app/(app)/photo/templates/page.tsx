import { requireAdmin } from "@/lib/auth";
import { PageHeader } from "@/components/ui";
import { DEFAULT_TEMPLATES, TEMPLATE_KEYS, TEMPLATE_NAMES, getTemplates } from "@/server/photos";
import { TemplateEditor } from "./template-editor";

export const metadata = { title: "Photo lists" };

export default async function TemplatesPage() {
  const ctx = await requireAdmin();
  const t = await ctx.db((tx) => getTemplates(tx));
  return (
    <div>
      <PageHeader title="Photo lists" back="/photo" subtitle="The photos the app asks for, in order, for each kind of item. One per line." />
      <TemplateEditor lists={TEMPLATE_KEYS.map((k) => ({ key: k, name: TEMPLATE_NAMES[k], text: t[k].map((s) => s.label).join("\n"), original: DEFAULT_TEMPLATES[k].map((s) => s.label).join("\n") }))} />
    </div>
  );
}
