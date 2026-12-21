import type { Metadata } from "next";
import { MiniAppWithdraw } from "./miniapp-withdraw.tsx";

export const metadata: Metadata = {
  title: "Withdraw · Verdict",
  description: "One-tap passkey withdrawal from your Verdict vault inside Telegram.",
};

export default function TelegramWithdrawPage() {
  return <MiniAppWithdraw />;
}
