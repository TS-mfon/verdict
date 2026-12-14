import { PayAddress } from "../../portfolio.tsx";

export default async function PayPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  return <PayAddress address={address} />;
}
