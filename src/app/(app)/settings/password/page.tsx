import { requireUser } from "@/lib/auth";
import { Card, Field, Input, PageHeader } from "@/components/ui";
import { ActionForm } from "../../data/_ui/action-form";
import { changePasswordAction } from "../actions";

export const metadata = { title: "Change password" };

export default async function PasswordPage() {
  const ctx = await requireUser();
  return (
    <div className="mx-auto max-w-md">
      <PageHeader title="Change your password" subtitle={ctx.profile.email ?? undefined} back="/settings" />
      <Card>
        <ActionForm action={changePasswordAction} submit="Change password" pending="Changing…" resetOnDone className="space-y-3">
          <Field label="Current password"><Input name="current" type="password" autoComplete="current-password" required /></Field>
          <Field label="New password" hint="At least 10 characters. A few random words work well."><Input name="next" type="password" autoComplete="new-password" minLength={10} required /></Field>
          <Field label="New password again"><Input name="again" type="password" autoComplete="new-password" minLength={10} required /></Field>
        </ActionForm>
      </Card>
      <p className="mt-3 text-sm text-charcoal-soft">Forgot your current password? Sign out and use “Forgot your password?” on the sign-in page, or ask the owner to set a new one for you from the Team page.</p>
    </div>
  );
}
