import type { Metadata } from "next";
import { AppShell } from "./shell.tsx";
import "./globals.css";

export const metadata: Metadata = {
  title: "Verdict — the market that settles itself",
  description: "Deposit USDC once on Stellar, trade real-world outcomes, and receive an immediate payout after GenLayer finalizes the source.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en" data-scroll-behavior="smooth"><body><AppShell>{children}</AppShell></body></html>;
}
