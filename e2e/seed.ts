// Fills the local development database with a small, realistic studio so every screen has something to show.
// Development only. Usage: npx tsx e2e/seed.ts
process.env.DATABASE_URL ??= "postgres://postgres@127.0.0.1:54329/resale_dev";
process.env.AUTH_MODE = "local"; process.env.ALLOW_LOCAL_AUTH = "yes"; process.env.STORAGE_MODE = "local";
import { execSync } from "child_process";
import fs from "fs";

async function main() {
  const { asService, asUser } = await import("../src/lib/db");
  const core = await import("../src/server/core");
  const owner = await asService(async (tx) => {
    const u = (await tx`select id, email from auth.users where email = 'owner@example.test'`)[0];
    await tx`insert into profiles(user_id, email, display_name, role, can_view_financials) values (${u.id}, ${u.email}, 'Kaitlyn', 'owner', true) on conflict (user_id) do update set display_name = 'Kaitlyn'`;
    return u.id as string;
  });
  // simple generated product pictures (flat colour cards), stored like real photos
  const dir = process.env.LOCAL_STORAGE_DIR ?? "/tmp/resale-storage";
  const pic = (code: string, n: number, colour: string) => {
    const p = `photos/${code}/seed-${n}.jpg`;
    fs.mkdirSync(`${dir}/photos/${code}`, { recursive: true });
    execSync(`python3 -c "from PIL import Image, ImageDraw; im=Image.new('RGB',(900,1200),'${colour}'); d=ImageDraw.Draw(im); d.ellipse((250,150,650,550),fill='#fffdf9'); d.rectangle((300,500,600,1050),fill='#fffdf9'); im.save('${dir}/${p}',quality=80)"`);
    return p;
  };
  await asUser(owner, async (tx) => {
    const sup = (await tx`insert into suppliers(name) values ('Bella Wholesale') on conflict (name) do update set name = excluded.name returning id`)[0].id;
    for (const u of ["A", "B"]) for (let s = 1; s <= 3; s++) for (let b = 1; b <= 4; b++)
      await tx`insert into locations(code, kind, capacity) values (${`${u}-0${s}-0${b}`}, 'bin', 20) on conflict do nothing`;
    const bins = await tx<{ id: string; code: string }[]>`select id, code from locations order by code`;
    await tx`update channels set enabled = true, account_status = 'active', fee_percent_bp = 800, processing_percent_bp = 290, processing_fixed_cents = 30 where key in ('whatnot','ebay')`;
    await tx`update channels set enabled = true where key = 'direct'`;
    const ch = Object.fromEntries((await tx`select key, id from channels`).map((c) => [c.key, c.id]));

    const dress = (await tx`insert into products(name, brand, category, subcategory, retail_cents, suggested_price_cents, upc, photo_template) values ('Wrap Midi Dress','Lulus','Dresses','Midi',6800,3800,'012345678905','apparel') returning id`)[0].id;
    const lot = (await tx`insert into purchase_lots(supplier_id, purchase_date, merchandise_cents, shipping_cents, tax_cents, qty_purchased, cost_basis, return_eligible, return_deadline)
                          values (${sup}, current_date - 40, 90000, 4500, 0, 60, 'verified', true, current_date + 5) returning id`)[0].id;
    const lines = [];
    for (const [size, color] of [["S", "Sage"], ["M", "Sage"], ["L", "Sage"], ["M", "Blush"]])
      lines.push({ variantId: (await tx`insert into variants(product_id, size, color) values (${dress}, ${size}, ${color}) returning id`)[0].id as string, qty: 15 });
    const items = await core.createBatch(tx, { productId: dress, lotId: lot, lines, condition: "new_with_tags", userId: owner });
    await core.allocateLotCosts(tx, lot, owner);
    for (let i = 0; i < items.length; i++) if (i < 44) await core.moveItems(tx, [items[i].id], bins[i % bins.length].id);
    await tx`update items set received_at = now() - (item_seq % 7) * interval '35 days' where lot_id = ${lot}`;
    for (let i = 0; i < 14; i++) await tx`insert into photos(item_id, storage_path, shot_type, sort) values (${items[i].id}, ${pic(items[i].item_code, 1, i % 2 ? "#e9cfc6" : "#8fa68a")}, 'front', 1)`;

    const bag = (await tx`insert into products(name, brand, category, photo_template, suggested_price_cents) values ('Leather Crossbody','Coach','Handbags','handbag',12000) returning id`)[0].id;
    const one = await core.createItems(tx, { count: 3, productId: bag, condition: "good", locationId: bins[2].id, userId: owner }); // cost unknown on purpose
    await tx`insert into photos(item_id, storage_path, shot_type, sort) values (${one[0].id}, ${pic(one[0].item_code, 1, "#b8a898")}, 'exterior', 1)`;
    await core.createItems(tx, { count: 4, quickName: "Mixed denim, needs sorting", userId: owner });
    await core.reserveLabels(tx, 10, owner);

    // sales: shipped, awaiting, refunded
    const day = (n: number) => new Date(Date.now() - n * 86400000);
    for (let i = 0; i < 6; i++) await core.recordSale(tx, { itemId: items[i].id, channelId: ch.whatnot, grossCents: 3400 + i * 200, shippingChargedCents: 599, shippingCostCents: 480, soldAt: day(20 - i * 3), order: { externalOrderId: `WN-10${i}`, buyer: `buyer${i}` } });
    await tx`update orders set status = 'shipped', shipped_at = now() - interval '2 days' where external_order_id in ('WN-100','WN-101','WN-102','WN-103')`;
    await tx`update items set status = 'shipped' where id in (select item_id from sales s join orders o on o.id = s.order_id where o.status = 'shipped')`;
    await tx`update orders set ship_by = now() + interval '1 day' where external_order_id = 'WN-104'`;
    await tx`update orders set ship_by = now() - interval '1 day' where external_order_id = 'WN-105'`;
    const s7 = await core.recordSale(tx, { itemId: items[6].id, channelId: ch.ebay, grossCents: 4200, soldAt: day(9), order: { externalOrderId: "EB-555" } });
    await core.recordRefund(tx, { saleId: s7.saleId, amountCents: 4200, feeRefundCents: 336, returnShippingCents: 520, itemReturned: true, restock: true, reason: "Didn't fit" });
    await core.recordSale(tx, { itemId: one[1].id, channelId: ch.direct, grossCents: 9500, noOrder: true, soldAt: day(2) }); // unknown cost sale
    await tx`insert into listings(item_id, channel_id, status, title, price_cents, approved_by, approved_at, published_at) values
               (${items[10].id}, ${ch.ebay}, 'active', 'Lulus Wrap Midi Dress Sage M NWT', 3800, ${owner}, now(), now()),
               (${items[11].id}, null, 'draft', 'Lulus Wrap Midi Dress Sage M', 3800, null, null, null)`;
    await tx`update items set status = 'listed', listed_at = now() where id = ${items[10].id}`;
    // one listing for three identical units (items 46 to 48, all L Sage): selling one raises "lower the quantity" on Listings to Update
    const qty = [items[45], items[46], items[47]];
    const qtyListing = (await tx`insert into listings(product_id, variant_id, channel_id, status, quantity, title, price_cents, approved_by, approved_at, published_at)
      select i.product_id, i.variant_id, ${ch.ebay}, 'active', 3, 'Lulus Wrap Midi Dress Sage L NWT (3 available)', 3800, ${owner}, now(), now() from items i where i.id = ${qty[0].id} returning id`)[0].id as string;
    await tx`insert into listing_items (listing_id, item_id) select ${qtyListing}, unnest(${qty.map((q) => q.id)}::uuid[])`;
    await tx`update items set status = 'listed', listed_at = now() where id in ${tx(qty.map((q) => q.id))}`;
    const show = (await tx`insert into shows(channel_id, title, scheduled_at) values (${ch.whatnot}, 'Friday Night Dresses', now() + interval '3 days') returning id`)[0].id;
    for (let i = 20; i < 26; i++) await tx`insert into show_items(show_id, item_id, position, lot_number, start_bid_cents) values (${show}, ${items[i].id}, ${i - 19}, ${i - 19}, 500)`;
    await tx`insert into expenses(spent_on, category, amount_cents, vendor) values (current_date - 12, 'packaging', 4599, 'Uline'), (current_date - 3, 'software', 1900, 'Label app')`;
    await tx`insert into payouts(channel_id, paid_on, amount_cents, external_ref) values (${ch.whatnot}, current_date - 5, 11000, 'PO-1')`;
    await tx`insert into owner_equity(happened_on, kind, amount_cents, note) values (current_date - 60, 'contribution', 150000, 'Getting started')`;
    await tx`insert into supplies(name, on_hand, low_at) values ('Poly mailers 10x13', 12, 25), ('4x6 shipping labels', 300, 100)`;
    // the ids every e2e script reads (e2e/lib.mjs seedIds), so no script hard-codes one
    const ids = {
      show, lot, dress, bag, firstItem: items[0].item_code, lastItem: items[items.length - 1].item_code, itemCount: items.length,
      awaiting: (await tx`select id from orders where external_order_id = 'WN-104'`)[0].id as string,
      sale: s7.saleId, listing: (await tx`select id from listings where status = 'draft' limit 1`)[0].id as string,
      activeListing: (await tx`select id from listings where status = 'active' limit 1`)[0].id as string,
      shelvedItem: items[0].item_code, freeItem: items[30].item_code, firstBin: bins[0].code,
      qtyListing, qtyItem: qty[0].item_code, holdItem: items[33].item_code, refundItem: items[36].item_code, writeOffItem: items[39].item_code,
    };
    fs.writeFileSync(new URL("./.seed.json", import.meta.url), JSON.stringify(ids, null, 2) + "\n");
    console.log(JSON.stringify(ids));
  });
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
