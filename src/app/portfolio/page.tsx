import { Portfolio } from "../portfolio.tsx";

export default async function PortfolioPage({ searchParams }: { searchParams: Promise<{ view?: string | string[] }> }) {
  const { view } = await searchParams;
  return <Portfolio key={String(view)} initialView={view === "add" || view === "withdraw" ? view : "overview"} />;
}
