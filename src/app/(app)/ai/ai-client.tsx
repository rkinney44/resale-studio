"use client";
import { useActionState, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { PlugZap } from "lucide-react";
import { Button, Field, Input, Notice } from "@/components/ui";
import { SubmitButton } from "@/components/form";
import type { AiTestResult } from "@/server/ai";
import { saveAiLimitsAction, testAiAction } from "./actions";

export function TestAi({ configured }: { configured: boolean }) {
  const router = useRouter();
  const [result, setResult] = useState<AiTestResult | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="space-y-3">
      <Button className="w-full" variant="secondary" disabled={pending || !configured} onClick={() => { setResult(null); start(async () => { setResult(await testAiAction().catch(() => ({ ok: false as const, reason: "failed" as const, message: "The test couldn't be run. Check your connection and try again." }))); router.refresh(); }); }}>
        <PlugZap className="h-5 w-5" aria-hidden /> {pending ? "Asking the AI service…" : "Test AI now"}
      </Button>
      {!configured && <p className="text-sm text-charcoal-soft">The test needs the key and the model to be set first.</p>}
      {result && (result.ok
        ? <Notice tone="sage" title="It worked">The AI service answered &ldquo;{result.reply}&rdquo; using <span className="font-mono text-[13px]">{result.model}</span> in {(result.ms / 1000).toFixed(1)} seconds{result.attempts > 1 ? ` (after ${result.attempts} tries)` : ""}. It reported {result.inputTokens} tokens in and {result.outputTokens} out.</Notice>
        : <Notice tone={result.limited ? "amber" : "rose"} title={result.limited ? "Not sent" : result.reason === "not_configured" ? "Not set up" : "It didn't work"}>{result.message}{result.attempts && result.attempts > 1 ? ` Tried ${result.attempts} times.` : ""} Everything in the app still works by hand.</Notice>)}
    </div>
  );
}

export function LimitsForm({ initial, model, pricesStale }: { initial: { daily: string; monthly: string; spend: string; input: string; output: string }; model: string | null; pricesStale: boolean }) {
  const [state, action] = useActionState(saveAiLimitsAction, null);
  return (
    <form action={action} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Most requests in one day" hint="Leave empty for the built-in limit of 200."><Input name="daily_requests" inputMode="numeric" defaultValue={initial.daily} placeholder="200" /></Field>
        <Field label="Most requests in one month" hint="Leave empty for the built-in limit of 3,000."><Input name="monthly_requests" inputMode="numeric" defaultValue={initial.monthly} placeholder="3000" /></Field>
      </div>
      <Field label="Most to spend in one month (dollars)" hint="Optional. Needs the two prices below. It is checked against the app's estimate, so treat it as a guard rail, not a bill."><Input name="monthly_spend" inputMode="decimal" defaultValue={initial.spend} placeholder="No spending limit" /></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Price per million input tokens (dollars)"><Input name="input_price" inputMode="decimal" defaultValue={initial.input} placeholder="Not entered" /></Field>
        <Field label="Price per million output tokens (dollars)"><Input name="output_price" inputMode="decimal" defaultValue={initial.output} placeholder="Not entered" /></Field>
      </div>
      <p className="text-sm text-charcoal-soft">Prices are not built into the app because they change. Copy the two prices for {model ? <span className="font-mono text-[13px]">{model}</span> : "your model"} from the AI provider&rsquo;s price list. Until they are entered, cost shows as unknown.</p>
      {pricesStale && <Notice tone="amber">The prices here were entered for a different model than the one now set. Check them against the price list and save again.</Notice>}
      <SubmitButton className="w-full">Save limits and prices</SubmitButton>
      {state?.saved && <Notice tone="sage">Saved.</Notice>}
      {state?.error && <Notice tone="rose">{state.error}</Notice>}
    </form>
  );
}
