import { ItemsLabelPage } from "../items-page";

export const metadata = { title: "Labels for new items" };
export default function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <ItemsLabelPage searchParams={searchParams} mode="labels" />;
}
