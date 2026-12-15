"use client";
import { useRef, useState, useTransition } from "react";
import { Button, Notice } from "@/components/ui";
import { prepareUploads } from "@/lib/upload-client";
import type { VerifyReport } from "@/server/backup";
import { checkBackupAction, checkBackupFilesAction, createTokenAction, revokeTokenAction, startBackupAction } from "../actions";

export function StartBackupButton({ label }: { label: string }) {
  const [busy, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <Button size="lg" disabled={busy} onClick={() => start(async () => { setError(null); const r = await startBackupAction(); if (!r.ok) setError(r.error); })}>{busy ? "Looking through your files…" : label}</Button>
      {error && <div className="mt-3"><Notice tone="rose">{error}</Notice></div>}
    </div>
  );
}

/** The off-site backup token: made once, shown once, replaceable and revocable. */
export function BackupToken({ exists, madeOn, hint }: { exists: boolean; madeOn: string | null; hint: string | null }) {
  const [busy, start] = useTransition();
  const [token, setToken] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: "sage" | "rose"; text: string } | null>(null);
  const make = () => {
    if (exists && !window.confirm("Make a new token? The old one stops working straight away, so the computer that uses it will need the new one.")) return;
    start(async () => { setNote(null); const r = await createTokenAction(); if (r.ok) setToken(r.data); else setNote({ tone: "rose", text: r.error }); });
  };
  const revoke = () => {
    if (!window.confirm("Turn the token off? Scheduled backups that use it will stop until you make a new one.")) return;
    start(async () => { setToken(null); const r = await revokeTokenAction(); setNote(r.ok ? { tone: "sage", text: r.data } : { tone: "rose", text: r.error }); });
  };
  return (
    <div>
      <p className="text-sm text-charcoal-soft">
        {exists ? <>A token is active{madeOn ? `, made ${madeOn}` : ""}{hint ? ` (ends in ${hint})` : ""}.</> : "No token yet. Scheduled backups are off."}
      </p>
      {token && (
        <div className="mt-3"><Notice tone="amber" title="Copy this now. It is shown only once.">
          <code className="mt-1 block break-all rounded-xl bg-paper p-3 text-sm">{token}</code>
          <p className="mt-2 text-sm">Anyone holding it can download a full copy of your business data, so keep it like a password. It can&apos;t change or delete anything.</p>
          <div className="mt-2"><Button size="sm" variant="secondary" onClick={() => navigator.clipboard?.writeText(token)}>Copy</Button></div>
        </Notice></div>
      )}
      {note && <div className="mt-3"><Notice tone={note.tone}>{note.text}</Notice></div>}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="secondary" disabled={busy} onClick={make}>{exists ? "Replace the token" : "Make a token"}</Button>
        {exists && <Button variant="ghost" disabled={busy} onClick={revoke}>Turn it off</Button>}
      </div>
    </div>
  );
}

/** "Check my backup": compare this site with a backup she holds. Files are checked a few at a time so no step runs long. */
export function CheckBackup() {
  const [busy, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<VerifyReport | null>(null);
  const [info, setInfo] = useState<{ madeAt: string; files: number; hasChecksums: boolean } | null>(null);
  const [files, setFiles] = useState<{ done: number; total: number; bytes: number; differences: string[]; finished: boolean } | null>(null);
  const db = useRef<HTMLInputElement>(null), list = useRef<HTMLInputElement>(null);
  function go() {
    setError(null); setReport(null); setFiles(null); setInfo(null);
    const part = db.current?.files?.[0], manifest = list.current?.files?.[0];
    if (!part) { setError("Choose the database part of your backup first."); return; }
    start(async () => {
      let fd = new FormData(); fd.set("database", part); if (manifest) fd.set("files", manifest);
      try { fd = await prepareUploads(fd); } catch (e) { setError(e instanceof Error ? e.message : "The upload didn't finish. Try again."); return; }
      const r = await checkBackupAction(fd);
      if (!r.ok) { setError(r.error); return; }
      setReport(r.data.report); setInfo({ madeAt: r.data.madeAt, files: r.data.files, hasChecksums: r.data.hasChecksums });
      const acc = { done: 0, total: r.data.files, bytes: 0, differences: [] as string[], finished: r.data.files === 0 };
      setFiles({ ...acc });
      while (acc.done < acc.total) {
        const step = await checkBackupFilesAction(acc.done);
        if (!step.ok) { setError(step.error); return; }
        acc.done = step.data.next; acc.bytes += step.data.bytes; acc.differences.push(...step.data.differences); acc.finished = step.data.done;
        setFiles({ ...acc, differences: [...acc.differences] });
      }
    });
  }
  const allGood = report?.ok && files?.finished && files.differences.length === 0;
  return (
    <div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm"><span className="font-medium">Database part</span><span className="block text-charcoal-soft">The zip whose name ends in -database.zip</span>
          <input ref={db} type="file" accept=".zip,application/zip" className="mt-1 block w-full rounded-2xl border border-dashed border-taupe bg-paper p-3 text-base" />
        </label>
        <label className="block text-sm"><span className="font-medium">Files list</span><span className="block text-charcoal-soft">The small file ending in files-manifest.ndjson</span>
          <input ref={list} type="file" accept=".ndjson,application/x-ndjson,text/plain" className="mt-1 block w-full rounded-2xl border border-dashed border-taupe bg-paper p-3 text-base" />
        </label>
      </div>
      <div className="mt-3"><Button variant="secondary" disabled={busy} onClick={go}>{busy ? "Checking…" : "Check my backup"}</Button></div>
      {error && <div className="mt-3"><Notice tone="rose">{error}</Notice></div>}
      {report && (
        <div className="mt-4" role="status" aria-live="polite">
          <Notice tone={allGood ? "sage" : files?.finished || !report.ok ? "amber" : "sage"} title={allGood ? "Everything matches" : !report.ok || (files?.differences.length ?? 0) > 0 ? "Some things are different" : "Records match. Checking files…"}>
            {info && <p className="text-sm">Compared with the backup made {info.madeAt}.{!report.ok && " If records were added or changed here since that backup, differences are expected: this check is meant for right after a backup, or for a restored copy."}</p>}
          </Notice>
          <ul className="mt-3 space-y-2 text-sm">
            {report.checks.map((c) => (
              <li key={c.name} className="rounded-2xl border border-taupe-soft bg-paper p-3">
                <span className="font-medium">{c.ok ? "✓ Matches: " : "✗ Different: "}{c.name}</span>
                <span className="block text-charcoal-soft">{c.detail}</span>
                {c.differences.length > 0 && <ul className="mt-1 list-disc pl-5">{c.differences.map((d) => <li key={d}>{d}</li>)}</ul>}
              </li>
            ))}
            {files && (
              <li className="rounded-2xl border border-taupe-soft bg-paper p-3">
                <span className="font-medium">{!files.finished ? "… Checking: " : files.differences.length ? "✗ Different: " : "✓ Matches: "}Every stored file has exactly the bytes in the backup</span>
                <span className="block text-charcoal-soft">{files.done.toLocaleString()} of {files.total.toLocaleString()} files read and compared{info && !info.hasChecksums ? ". Add the files list above for a complete check: without it, files new to this backup have no checksum to compare." : ""}</span>
                {files.differences.length > 0 && <ul className="mt-1 list-disc pl-5">{files.differences.slice(0, 25).map((d) => <li key={d}>{d}</li>)}{files.differences.length > 25 && <li>…and {files.differences.length - 25} more</li>}</ul>}
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
