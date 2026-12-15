import { can, requireFin } from "@/lib/auth";
import { Card, CardTitle, Notice, PageHeader } from "@/components/ui";
import { accountingSettings } from "@/server/accounting";
import { setReviewedAction } from "../actions";
import { ActionForm, Submit } from "../_ui/action-form";
import { MoneyNav } from "../_ui/bits";

export const metadata = { title: "How costs are counted" };

export default async function MethodPage() {
  const ctx = await requireFin();
  const st = await ctx.db((tx) => accountingSettings(tx));
  const write = can(ctx, "finance");
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="How the numbers are worked out" subtitle="In plain words, so you and your accountant are looking at the same thing" />
      <MoneyNav current="/money/method" />
      <Card>
        <CardTitle>Each item carries its own cost</CardTitle>
        <p className="mt-1">This app keeps a cost on every single item: its share of what you paid for the purchase it came from, including shipping and tax, less any discount. When that exact item sells, that exact cost is what counts against the sale.</p>
        <p className="mt-2">Accountants call this <strong>specific identification</strong>. It&apos;s the only method this app uses. It does not use averages or &quot;first in, first out&quot;.</p>
        <p className="mt-2 text-charcoal-soft">Whether this is the right method for your taxes is a question for your accountant. Please go over it with them.</p>
      </Card>
      <Card className="mt-4">
        <CardTitle>The rules everything follows</CardTitle>
        <ul className="mt-2 list-disc space-y-2 pl-5">
          <li><strong>Buying inventory isn&apos;t an expense yet.</strong> The cost sits in your inventory until each item sells.</li>
          <li><strong>Unknown is not zero.</strong> If an item&apos;s cost isn&apos;t known, its profit is left blank and reports say they&apos;re provisional. Nothing is ever quietly counted as $0.</li>
          <li><strong>A payout isn&apos;t new income.</strong> It&apos;s a marketplace paying you for sales already counted.</li>
          <li><strong>Refunds lower what you kept.</strong> If the item comes back and goes back on the shelf, its cost returns to inventory.</li>
          <li><strong>Your own money</strong> going in or out doesn&apos;t change profit.</li>
          <li><strong>Every amount is stored in whole cents</strong>, so totals always add up exactly.</li>
        </ul>
      </Card>
      <Card className="mt-4">
        <CardTitle>Reviewed with your accountant?</CardTitle>
        <p className="mt-1 text-charcoal-soft">Until you say so, every report is labeled &quot;Management report, not reviewed by an accountant&quot;. Even after, these stay your own management reports, not audited statements.</p>
        <div className="mt-3"><Notice tone={st.reviewed_with_accountant ? "sage" : "amber"}>{st.reviewed_with_accountant ? "You've marked this approach as reviewed with your accountant." : "Not marked as reviewed yet."}</Notice></div>
        {write ? (
          <ActionForm action={setReviewedAction} className="mt-3">
            <input type="hidden" name="reviewed" value={st.reviewed_with_accountant ? "no" : "yes"} />
            <Submit variant="secondary" className="w-full" confirm={st.reviewed_with_accountant ? "Go back to labeling reports as not reviewed?" : "Only confirm this if your accountant has actually looked at how costs are counted here. Mark as reviewed?"}>
              {st.reviewed_with_accountant ? "Mark as not reviewed" : "My accountant has reviewed this"}</Submit>
          </ActionForm>
        ) : <p className="mt-2 text-sm text-charcoal-soft">Only the owner can change this.</p>}
      </Card>
    </div>
  );
}
