import "server-only";
import { fileUrls } from "@/lib/storage";
import type { QueueItem } from "@/server/live";
import type { Line } from "./shared";

/** Turn queue rows into what the browser needs, with photo links that last as long as a show does. */
export async function toLines(q: QueueItem[], o: { fin: boolean; photoSeconds?: number }): Promise<Line[]> {
  const urls = await fileUrls(q.map((i) => i.photoPath), o.photoSeconds ?? 3600);
  return q.map((i, n) => ({
    showItemId: i.showItemId, itemId: i.itemId, code: i.itemCode, name: i.name, size: i.size, color: i.color, condition: i.condition, defects: i.defects, description: i.description,
    photo: urls[n], lot: i.lotNumber, position: i.position, startBidCents: i.startBidCents, plannedPriceCents: i.plannedPriceCents,
    result: i.result, soldPriceCents: o.fin ? i.soldPriceCents : null, // sale amounts are private
     buyer: i.buyer, orderRef: i.externalOrderRef, itemStatus: i.itemStatus,
    money: i.money ? { costCents: i.money.costCents, breakEvenCents: i.money.breakEvenCents, feesSet: i.money.feesSet, ruleName: i.money.ruleName, ruleStartBidCents: i.money.ruleStartBidCents, rulePriceCents: i.money.rulePriceCents, expectedProfitCents: i.money.expectedProfitCents, feesEstimated: i.money.feesEstimated } : null,
  }));
}
