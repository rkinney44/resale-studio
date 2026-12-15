import { ItemsLabelPage } from "../items-page";

export const metadata = { title: "Hangtags" };
export default function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <ItemsLabelPage searchParams={searchParams} mode="hangtags" />;
}
