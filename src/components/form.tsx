"use client";
import { useFormStatus } from "react-dom";
import { Button } from "@/components/ui";

export function SubmitButton({ children, pendingText = "Saving…", ...props }: React.ComponentProps<typeof Button> & { pendingText?: string }) {
  const { pending } = useFormStatus();
  return <Button type="submit" disabled={pending || props.disabled} {...props}>{pending ? pendingText : children}</Button>;
}

/** A button that asks "are you sure" before submitting its form. */
export function ConfirmButton({ children, message, ...props }: React.ComponentProps<typeof Button> & { message: string }) {
  return <Button type="submit" onClick={(e) => { if (!window.confirm(message)) e.preventDefault(); }} {...props}>{children}</Button>;
}
