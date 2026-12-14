import { MarketDetail } from "../../market-detail.tsx";

export default async function MarketPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ side?: string | string[] }>;
}) {
  const [{ id }, { side }] = await Promise.all([params, searchParams]);
  return <MarketDetail id={id} initialSide={side === "no" ? "No" : "Yes"} />;
}
