"use client";
import Link from "next/link";
import { useState } from "react";
import { Notice } from "@/components/ui";
import type { FieldDef, ImportKind } from "@/server/imports";
import type { SalesField } from "@/server/whatnot";
import { BankImport } from "../../money/_ui/bank-import";
import { SalesImport } from "../../whatnot/panels";
import { ImportWizard } from "../../data/import/[kind]/wizard";
import { completeHandoffAction } from "../actions";

type Route = "bank_lines" | "whatnot_report" | ImportKind;

/** The existing importer, with the stored file already loaded. When it finishes, the file is marked done in the inbox. */
export function Handoff({ fileId, entryId, route, file, bank, whatnot, wizard }: {
  fileId: string; entryId: string; route: Route; file: { url: string; name: string };
  bank?: { accounts: string[] };
  whatnot?: { fields: { key: SalesField; label: string; required: boolean }[]; shows: { id: string; title: string }[] };
  wizard?: { kind: ImportKind; title: string; noun: string; fields: FieldDef[]; canCost: boolean; channels: { id: string; name: string; historical: boolean }[] };
}) {
  const [done, setDone] = useState<{ ok: boolean; text: string } | null>(null);
  const finished = async (batchId: string) => {
    const r = await completeHandoffAction(fileId, entryId, route, batchId);
    setDone(r.ok ? { ok: true, text: "Saved. This file is marked as done in Add from a file." } : { ok: false, text: `The import is saved, but the file couldn't be marked as done: ${r.error}` });
  };
  return (
    <div className="space-y-4">
      {route === "bank_lines" && bank && <BankImport accounts={bank.accounts} preload={file} onImported={finished} />}
      {route === "whatnot_report" && whatnot && <SalesImport fields={whatnot.fields} shows={whatnot.shows} preload={file} onImported={finished} />}
      {wizard && <ImportWizard {...wizard} preload={file} onImported={finished} />}
      {done && (
        <div role="status"><Notice tone={done.ok ? "sage" : "amber"}>{done.text} <Link className="font-medium underline" href="/inbox">Back to Add from a file</Link></Notice></div>
      )}
    </div>
  );
}
