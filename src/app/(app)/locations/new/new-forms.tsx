"use client";
import { useActionState, useMemo, useState } from "react";
import { Card, Field, Input, Notice, Select } from "@/components/ui";
import { SubmitButton } from "@/components/form";
import { cn } from "@/lib/cn";
import { binCode } from "@/lib/codes";
import { addPlace, addRack, addUnit } from "../actions";

type Kind = "unit" | "rack" | "bin" | "station" | "room";
const KINDS: { key: Kind; label: string }[] = [
  { key: "unit", label: "Shelving unit" }, { key: "rack", label: "Garment rack" }, { key: "bin", label: "One bin" }, { key: "station", label: "Station" }, { key: "room", label: "Room or zone" },
];
const int = (s: string) => (/^\d+$/.test(s) ? Number(s) : NaN);
const digits = (s: string) => s.replace(/\D/g, "").slice(0, 3);

function AreaSelect({ areas }: { areas: { id: string; label: string }[] }) {
  if (!areas.length) return null;
  return <Field label="Which room or zone is it in? (optional)"><Select name="parent" defaultValue=""><option value="">Not set</option>{areas.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>;
}

export function NewForms({ initialKind, initialCode, areas, taken }: { initialKind: Kind; initialCode: string; areas: { id: string; label: string }[]; taken: string[] }) {
  const [kind, setKind] = useState<Kind>(initialKind);
  return (
    <div className="space-y-4">
      <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1" role="tablist" aria-label="What are you adding?">
        {KINDS.map((k) => (
          <button key={k.key} type="button" role="tab" aria-selected={kind === k.key} onClick={() => setKind(k.key)}
            className={cn("h-11 shrink-0 rounded-full border px-4 text-sm font-medium transition", kind === k.key ? "border-charcoal bg-charcoal text-ivory" : "border-taupe-soft bg-paper")}>{k.label}</button>
        ))}
      </div>
      {kind === "unit" && <UnitForm areas={areas} taken={taken} />}
      {kind === "rack" && <RackForm areas={areas} taken={taken} />}
      {kind === "bin" && <PlaceForm kind="bin" initialCode={initialCode} areas={areas} />}
      {kind === "station" && <PlaceForm kind="station" initialCode="" areas={areas} />}
      {kind === "room" && <PlaceForm kind="room" initialCode="" areas={[]} />}
    </div>
  );
}

function nextLetter(taken: string[]): string {
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") if (!taken.includes(c)) return c;
  return "";
}

/** The shelving unit wizard. Also shown on the first-run screen, where `next="welcome"` sends her back there afterwards. */
export function UnitForm({ areas, taken, next }: { areas: { id: string; label: string }[]; taken: string[]; next?: "welcome" }) {
  const [state, action] = useActionState(addUnit, null);
  const [unit, setUnit] = useState(() => nextLetter(taken));
  const [shelves, setShelves] = useState("4");
  const [bins, setBins] = useState("3");
  const preview = useMemo(() => {
    const s = int(shelves), b = int(bins), u = unit.trim().toUpperCase();
    if (!/^[A-Z]{1,3}$/.test(u) || !(s >= 1 && s <= 99) || !(b >= 0 && b <= 99)) return null;
    const spots = b === 0 ? s : s * b;
    return { u, s, b, spots, first: b === 0 ? binCode(u, 1) : binCode(u, 1, 1), last: b === 0 ? binCode(u, s) : binCode(u, s, b) };
  }, [unit, shelves, bins]);
  const exists = preview && taken.includes(preview.u);
  return (
    <Card>
      <form action={action} className="space-y-4">
        {next && <input type="hidden" name="next" value={next} />}
        <Field label="Letter for this unit" hint="One to three letters. It goes on every label, like A-03-02.">
          <Input name="unit" value={unit} onChange={(e) => setUnit(e.target.value.replace(/[^a-zA-Z]/g, "").toUpperCase().slice(0, 3))} autoCapitalize="characters" autoCorrect="off" required />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="How many shelves?"><Input name="shelves" inputMode="numeric" value={shelves} onChange={(e) => setShelves(digits(e.target.value))} required /></Field>
          <Field label="Bins on each shelf" hint="0 if items sit right on the shelf."><Input name="bins" inputMode="numeric" value={bins} onChange={(e) => setBins(digits(e.target.value))} required /></Field>
        </div>
        <Field label={`How many items fit in each ${bins === "0" ? "shelf" : "bin"}? (optional)`} hint="A rough number is fine. You can change it later."><Input name="capacity" inputMode="numeric" placeholder="Leave empty if you're not sure" /></Field>
        <Field label="A name to remember it by (optional)"><Input name="name" placeholder="Closet shelves" maxLength={60} /></Field>
        <AreaSelect areas={areas} />
        {preview && (
          <Notice tone={exists ? "amber" : "sage"} title={exists ? `Unit ${preview.u} already exists` : `This makes ${preview.spots} ${preview.spots === 1 ? "spot" : "spots"}`}>
            {exists ? "Anything missing will be added. Nothing already there is changed. " : ""}
            {preview.first} through {preview.last}. Shelf 01 is the bottom shelf{preview.b > 0 ? ", bin 01 is on the left" : ""}.
          </Notice>
        )}
        <SubmitButton size="lg" className="w-full" disabled={!preview} pendingText="Setting it up…">Create unit {preview?.u ?? ""}</SubmitButton>
        {state?.error && <Notice tone="rose">{state.error}</Notice>}
      </form>
    </Card>
  );
}

function RackForm({ areas, taken }: { areas: { id: string; label: string }[]; taken: string[] }) {
  const [state, action] = useActionState(addRack, null);
  const [code, setCode] = useState(() => (taken.includes("R") ? "" : "R"));
  const [positions, setPositions] = useState("4");
  const n = int(positions), ok = /^[A-Z]{1,3}$/.test(code) && n >= 1 && n <= 99;
  return (
    <Card>
      <form action={action} className="space-y-4">
        <Field label="Letter for this rack" hint="One to three letters, like R."><Input name="code" value={code} onChange={(e) => setCode(e.target.value.replace(/[^a-zA-Z]/g, "").toUpperCase().slice(0, 3))} autoCapitalize="characters" autoCorrect="off" required /></Field>
        <Field label="How many hanging sections?" hint="Split the rail into sections so you know where on the rack to look."><Input name="positions" inputMode="numeric" value={positions} onChange={(e) => setPositions(digits(e.target.value))} required /></Field>
        <Field label="How many items hang in each section? (optional)"><Input name="capacity" inputMode="numeric" placeholder="Leave empty if you're not sure" /></Field>
        <Field label="A name to remember it by (optional)"><Input name="name" placeholder="Rolling rack by the window" maxLength={60} /></Field>
        <AreaSelect areas={areas} />
        {ok && <Notice tone="sage" title={`This makes ${n} hanging ${n === 1 ? "section" : "sections"}`}>{binCode(code, 1)} through {binCode(code, n)}, left to right.</Notice>}
        <SubmitButton size="lg" className="w-full" disabled={!ok} pendingText="Setting it up…">Create rack {code}</SubmitButton>
        {state?.error && <Notice tone="rose">{state.error}</Notice>}
      </form>
    </Card>
  );
}

function PlaceForm({ kind, initialCode, areas }: { kind: "bin" | "station" | "room"; initialCode: string; areas: { id: string; label: string }[] }) {
  const [state, action] = useActionState(addPlace, null);
  const [code, setCode] = useState(initialCode);
  const [roomKind, setRoomKind] = useState("room");
  return (
    <Card>
      <form action={action} className="space-y-4">
        {kind === "room"
          ? <Field label="Is it a room or a zone?"><Select name="kind" value={roomKind} onChange={(e) => setRoomKind(e.target.value)}><option value="room">Room</option><option value="zone">Zone (part of a room)</option></Select></Field>
          : <input type="hidden" name="kind" value={kind} />}
        {kind === "station" && (
          <Field label="What is this station for?">
            <Select name="station_type" defaultValue="processing"><option value="processing">Processing new items</option><option value="photography">Taking photos</option><option value="fulfillment">Packing orders</option></Select>
          </Field>
        )}
        <Field label="Short name for the label" hint={kind === "bin" ? "Like C-01-01 or TOTE-4. Letters, numbers and dashes." : kind === "station" ? "Like PHOTO or PACK." : "Like GARAGE or CLOSET."}>
          <Input name="code" value={code} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/\s+/g, "-").slice(0, 20))} autoCapitalize="characters" autoCorrect="off" required />
        </Field>
        <Field label="Full name (optional)"><Input name="name" maxLength={60} placeholder={kind === "bin" ? "Winter coats tote" : kind === "station" ? "Photo table" : "Garage"} /></Field>
        {kind !== "room" && <Field label="How many items fit? (optional)"><Input name="capacity" inputMode="numeric" placeholder="Leave empty if you're not sure" /></Field>}
        <AreaSelect areas={areas} />
        <SubmitButton size="lg" className="w-full" disabled={!code.trim()} pendingText="Saving…">Add {code || "it"}</SubmitButton>
        {state?.error && <Notice tone="rose">{state.error}</Notice>}
      </form>
    </Card>
  );
}
