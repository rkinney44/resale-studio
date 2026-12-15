import { can, type Ctx } from "@/lib/auth";
import type { ImportKind } from "@/server/imports";

/** Who may do what on the Import & Export page. The database enforces the same rules again underneath. */
export function dataAccess(ctx: Ctx) {
  const money = ctx.canFin && ctx.isAdmin; // may record purchases, costs and sales
  return {
    importInventory: can(ctx, "inventory"),
    importMoney: money,
    /** cost column in an inventory spreadsheet */
    cost: money,
    rollback: ctx.isAdmin,
    completeExport: ctx.isAdmin || ctx.canFin,
    any: ctx.canFin || can(ctx, "inventory"),
  };
}
export function mayImport(ctx: Ctx, kind: ImportKind) {
  const a = dataAccess(ctx);
  return kind === "inventory" ? a.importInventory : a.importMoney;
}
export const KIND_INFO: Record<ImportKind, { title: string; blurb: string; noun: string; template: string }> = {
  inventory: { title: "Inventory", blurb: "Items you already own, from a spreadsheet. Each row can make one item or several.", noun: "items", template: "/templates/inventory-template.csv" },
  purchases: { title: "Purchases", blurb: "Hauls and orders you bought, with what they cost.", noun: "purchases", template: "/templates/purchases-template.csv" },
  sales: { title: "Sales", blurb: "Sales from any marketplace, including old Vinted sales.", noun: "sales", template: "/templates/sales-template.csv" },
};
