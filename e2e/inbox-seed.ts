// Adds a few "Add from a file" files to the seeded development studio, for the crawl and screenshots.
// Development only. Run after e2e/seed.ts: npx tsx --conditions=react-server e2e/inbox-seed.ts (adds its ids to e2e/.seed.json).
// The suggestions on the first file are typed in here to show what an AI reading looks like on screen; they are
// sample data, not a real AI answer (no AI key exists in this environment).
process.env.DATABASE_URL ??= "postgres://postgres@127.0.0.1:54329/resale_dev";
process.env.AUTH_MODE = "local"; process.env.ALLOW_LOCAL_AUTH = "yes"; process.env.STORAGE_MODE = "local";
import { execSync } from "child_process";
import fs from "fs";

async function main() {
  const { asService, asUser } = await import("../src/lib/db");
  const I = await import("../src/server/inbox");
  const storage = await import("../src/lib/storage");
  const owner = (await asService((tx) => tx`select user_id from profiles where role = 'owner' and active limit 1`))[0].user_id as string;
  const db = <T,>(fn: (tx: import("../src/lib/db").Tx) => Promise<T>) => asUser(owner, fn);
  const add = async (name: string, data: Buffer) => {
    const t = I.fileTypeOf(null, name)!;
    const path = I.inboxPath(t.ext);
    await storage.putFile(path, data, t.mime);
    const r = await db((tx) => I.registerInboxFile(tx, { storagePath: path, filename: name, mime: t.mime, bytes: data.byteLength, sha256: I.sha256Hex(data), fileType: t.type, userId: owner }));
    if (r.status !== "created") throw new Error(`${name} was already added`);
    return r.id;
  };
  const tmp = "/tmp/inbox-seed-receipt.jpg";
  execSync(`python3 -c "
from PIL import Image, ImageDraw
im=Image.new('RGB',(700,1100),'#fbfaf6'); d=ImageDraw.Draw(im)
y=60
for line in ['THRIFT TOWN #212','Springfield','','12/02/2026  2:14 PM','','Dress            19.99','Dress            19.99','Jeans             9.99','','SUBTOTAL         49.97','TAX               3.32','TOTAL            53.29','','VISA ****4421    53.29','','THANK YOU']:
    d.text((60,y),line,fill='#222'); y+=52
im.save('${tmp}',quality=85)"`);
  const receipt = await add("IMG_4821.jpg", fs.readFileSync(tmp));
  await db(async (tx) => {
    await tx`update inbox_files set status = 'needs_review', ai_state = 'read', detected = 'purchase_receipt' where id = ${receipt}`;
    await tx`insert into inbox_entries (file_id, seq, kind, source, data, confidence) values
      (${receipt}, 1, 'purchase', 'ai', ${tx.json({ counterparty: "Thrift Town", date: "2026-12-02", total_cents: 5329, merchandise_cents: 4997, shipping_cents: null, tax_cents: 332, discount_cents: null, fees_cents: null, payment_method: "Visa", lines: [{ description: "Dress", quantity: 2, unit_price_cents: 1999 }, { description: "Jeans", quantity: 1, unit_price_cents: 999 }] } as never)},
       ${tx.json({ counterparty: "high", date: "high", total_cents: "high", merchandise_cents: "medium", tax_cents: "high", payment_method: "low" } as never)})`;
  });
  const manual = await add("scan-0042.jpg", fs.readFileSync(tmp).subarray(0, fs.readFileSync(tmp).length - 1));
  await I.processInboxFile(db, manual, { userId: owner }); // no AI key here: a "What is this?" entry to fill in by hand
  const bank = await add("chase-december.csv", Buffer.from("Posting Date,Description,Amount\n12/01/2026,USPS POSTAGE,-9.65\n12/03/2026,WHATNOT PAYOUT,110.00\n12/05/2026,ULINE,-45.99\n"));
  await I.processInboxFile(db, bank, { userId: owner });
  const saved = await add("canva-invoice.txt", Buffer.from("Canva Pro\nInvoice 2026-1188\nDecember 1, 2026\nTotal $12.99"));
  await I.processInboxFile(db, saved, { userId: owner });
  const entry = (await db((tx) => tx`select id from inbox_entries where file_id = ${saved} limit 1`))[0].id as string;
  await db((tx) => I.saveEntry(tx, entry, { kind: "expense", data: { counterparty: "Canva", date: "2026-12-01", total_cents: 1299, category: "software" } }, owner));
  const old = await add("old-ledger.xls", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]));
  await I.processInboxFile(db, old, { userId: owner });
  const bankEntry = (await db((tx) => tx`select id from inbox_entries where file_id = ${bank} limit 1`))[0].id as string;

  const f = new URL("./.seed.json", import.meta.url);
  const ids = { ...JSON.parse(fs.readFileSync(f, "utf8")), inboxReceipt: receipt, inboxManual: manual, inboxBank: bank, inboxBankEntry: bankEntry, inboxSaved: saved, inboxFailed: old };
  fs.writeFileSync(f, JSON.stringify(ids, null, 2) + "\n");
  console.log(JSON.stringify({ receipt, manual, bank, saved, old }));
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
