import { ITEM_FORMATS } from "@/server/labels";
import { servePdf } from "../_lib";

// One test label with an outline at the label edge, to check the paper size before printing a batch.
export async function GET(req: Request) {
  return servePdf(req, "test-label", ITEM_FORMATS, async () => [{ kind: "test" }]);
}
