"use client";

import Link from "next/link";
import { ArrowDownLeft, ArrowRight, ArrowUpRight, Activity as ActivityIcon, ReceiptText, Wallet } from "lucide-react";
import { useMemo, useState } from "react";
import { formatUsdc } from "../lib/amounts.ts";
import { stellarExplorer } from "../lib/config.ts";
import type { PortfolioTrade } from "../lib/portfolio.ts";
import type { PublicMarket } from "../lib/public.ts";
import { usePortfolio } from "./positions.tsx";
import { Withdrawals } from "./portfolio.tsx";
import { useResource, useSession } from "./shell.tsx";

const sourceLabel: Record<PortfolioTrade["source"], string> = {
  wallet: "Stellar wallet",
  passkey: "Passkey account",
  telegram: "Telegram",
};

function tradeDate(timestamp: number) {
  if (!timestamp) return "Recorded trade";
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
    .format(new Date(timestamp * 1_000));
}

function marketLookup(markets: PublicMarket[]) {
  return new Map(markets.map(market => [market.id, market]));
}

export function ActivityPage() {
  const { owner, connect, walletMode } = useSession();
  const [view, setView] = useState<"Withdrawals" | "Trades">("Withdrawals");
  const { data: markets } = useResource<PublicMarket[]>("/api/markets", 30_000, "verdict:market-catalog");
  const portfolio = usePortfolio();
  const trades = useMemo(() => {
    const byId = marketLookup(markets ?? []);
    return portfolio.trades.map(trade => ({ trade, market: byId.get(trade.marketId) }));
  }, [markets, portfolio.trades]);
  const tradeVolume = portfolio.trades.reduce((sum, trade) => sum + BigInt(trade.usdc), 0n);
  const tracked = new Set(portfolio.trades.map(trade => trade.marketId)).size;

  if (!owner) return <>
    <div className="page-heading"><div><span className="eyebrow">ACCOUNT HISTORY</span><h1>Activity</h1>
      <p>Withdrawals, verified trade entries, and the receipts behind every move.</p></div></div>
    <section className="empty-state premium-empty"><ReceiptText size={30} /><h2>Your activity, all in one place</h2>
      <p>Connect to follow CCTP deliveries and review your entry history.</p>
      <button className="button primary" onClick={() => void connect()}><Wallet size={16} /> Connect account</button></section>
  </>;

  return <>
    <div className="page-heading"><div><span className="eyebrow">ACCOUNT HISTORY · {walletMode === "passkey" ? "PASSKEY" : "STELLAR"}</span><h1>Activity</h1>
      <p>Every withdrawal and verified trade entry, with public receipts where available.</p></div>
      <div className="portfolio-heading-actions"><Link className="button" href="/positions">Positions <ArrowRight size={15} /></Link>
        <Link className="button" href="/portfolio"><Wallet size={15} /> Portfolio</Link></div></div>
    <div className="activity-summary">
      <article className="glossy"><span className="activity-icon"><ArrowUpRight size={17} /></span><div><span>Trade volume</span><strong>{formatUsdc(tradeVolume)} <small>USDC</small></strong></div></article>
      <article className="glossy"><span className="activity-icon"><ArrowDownLeft size={17} /></span><div><span>Tracked markets</span><strong>{tracked}</strong></div></article>
      <article className="glossy"><span className="activity-icon"><ActivityIcon size={17} /></span><div><span>Network</span><strong>Stellar testnet</strong></div></article>
    </div>
    <div className="activity-tabs" role="tablist" aria-label="Activity type">
      {(["Withdrawals", "Trades"] as const).map(value => <button key={value} role="tab" aria-selected={view === value}
        className={view === value ? "selected" : ""} onClick={() => setView(value)}>{value}</button>)}
    </div>
    {view === "Withdrawals" && <div className="activity-view"><Withdrawals /></div>}
    {view === "Trades" && <section className="panel glossy trade-activity">
      <div className="section-head"><div><span className="eyebrow">VERIFIED LEDGER</span><h2>Trade entries</h2></div><span className="subtle">Synced from Stellar receipts</span></div>
      {portfolio.error && <p className="inline-error" role="alert">{portfolio.error} <button className="text-link plain-button" onClick={portfolio.refresh}>Try again</button></p>}
      {!portfolio.trades.length && <div className="empty-activity"><ReceiptText size={24} /><p>Trades you make from now on will appear here with their cost basis, across every device.</p>
        <Link className="button" href="/markets">Find a market <ArrowRight size={14} /></Link></div>}
      {trades.map(({ trade, market }) => <div className="trade-activity-row" key={trade.txHash}>
        <Link className="trade-activity-link" href={market ? "/markets/" + trade.marketId : "/markets"}>
          <div><strong>{market?.terms.question ?? "Market #" + trade.marketId}</strong>
            <span>{tradeDate(trade.observedAt)} · {sourceLabel[trade.source]}</span></div>
          <div className="trade-activity-amounts">
            <span className={trade.side === "Yes" ? "yes" : "no"}>{trade.side} {formatUsdc(trade.usdc)}</span>
            <span className="trade-shares">{trade.action === "Sell" ? "Sold" : "Bought"} {formatUsdc(trade.shares)}</span>
          </div>
        </Link>
        <a className="trade-receipt-link" href={stellarExplorer(trade.txHash)} target="_blank" rel="noreferrer"
          aria-label={"Open Stellar receipt " + trade.txHash.slice(0, 8)}>
          <ArrowUpRight size={15} /></a>
      </div>)}
    </section>}
  </>;
}
