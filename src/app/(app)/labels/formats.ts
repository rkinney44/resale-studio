import { FORMATS, type LabelFormat } from "@/server/labels";
import type { FormatOption } from "./print-panel";

export function formatOptions(keys: LabelFormat[]): FormatOption[] {
  return keys.map((k) => ({ key: k, name: FORMATS[k].name, paper: FORMATS[k].paper }));
}
