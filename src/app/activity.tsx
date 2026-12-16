"use client";

import Link from "next/link";
import { ArrowDownLeft, ArrowRight, ArrowUpRight, Activity as ActivityIcon, ReceiptText, Wallet } from "lucide-react";
import { useMemo, useState } from "react";
import { formatUsdc } from "../lib/amounts.ts";
import { readCostBook } from "../lib/position-cost.ts";
import type { PublicMarket } from "../lib/public.ts";
import { Withdrawals } from "./portfolio.tsx";
import { useResource, useSession } from "./shell.tsx";

type CostActivity = { marketId: string; yesCost: bigint; noCost: bigint; updatedAt: number; market?: PublicMarket };

function costActivity(owner: string, markets: PublicMarket[]) {
  const byId = new Map(markets.map(market => [market.id, market]));
  return Object.entries(readCostBook(owner)).map(([marketId, value]) => {
    let yesCost = 0n;
    let noCost = 0n;
    try { yesCost = BigInt(value.yesCost); noCost = BigInt(value.noCost); } catch { /* Ignore corrupt local cost history. */ }
    return { marketId, yesCost, noCost, updatedAt: value.updatedAt, market: byId.get(marketId) } as CostActivity;
  }).filter(row => row.yesCost > 0n || row.noCost > 0n || row.updatedAt > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function ActivityPage() {
  const { owner, connect, walletMode } = useSession();
  const [view, setView] = useState<"Withdrawals" | "Trades">("Withdrawals");
  const { data: markets } = useResource<PublicMarket[]>("/api/markets", 30_000, "verdict:market-catalog");
  const trades = useMemo(() => owner ? costActivity(owner, markets ?? []) : [], [owner, markets]);
  const tradeVolume = trades.reduce((sum, row) => sum + row.yesCost + row.noCost, 0n);

  if (!owner) return <>
    <div className="page-heading"><div><span className="eyebrow">ACCOUNT HISTORY</span><h1>Activity</h1>
      <p>Withdrawals, trade entries, and the receipts behind every move.</p></div></div>
    <section className="empty-state premium-empty"><ReceiptText size={30} /><h2>Your activity, all in one place</h2>
      <p>Connect to follow CCTP deliveries and review your entry history.</p>
      <button className="button primary" onClick={() => void connect()}><Wallet size={16} /> Connect account</button></section>
  </>;

  return <>
    <div className="page-heading"><div><span className="eyebrow">ACCOUNT HISTORY · {walletMode === "passkey" ? "PASSKEY" : "STELLAR"}</span><h1>Activity</h1>
      <p>Every withdrawal and trade entry, with public receipts where available.</p></div>
      <div className="portfolio-heading-actions"><Link className="button" href="/positions">Positions <ArrowRight size={15} /></Link>
        <Link className="button" href="/portfolio"><Wallet size={15} /> Portfolio</Link></div></div>
    <div className="activity-summary">
      <article className="glossy"><span className="activity-icon"><ArrowUpRight size={17} /></span><div><span>Trade entries</span><strong>{formatUsdc(tradeVolume)} <small>USDC</small></strong></div></article>
      <article className="glossy"><span className="activity-icon"><ArrowDownLeft size={17} /></span><div><span>Tracked positions</span><strong>{trades.length}</strong></div></article>
      <article className="glossy"><span className="activity-icon"><ActivityIcon size={17} /></span><div><span>Network</span><strong>Stellar testnet</strong></div></article>
    </div>
    <div className="activity-tabs" role="tablist" aria-label="Activity type">
      {(["Withdrawals", "Trades"] as const).map(value => <button key={value} role="tab" aria-selected={view === value}
        className={view === value ? "selected" : ""} onClick={() => setView(value)}>{value}</button>)}
    </div>
    {view === "Withdrawals" && <div className="activity-view"><Withdrawals /></div>}
    {view === "Trades" && <section className="panel glossy trade-activity">
      <div className="section-head"><div><span className="eyebrow">ENTRY LEDGER</span><h2>Trade entries</h2></div><span className="subtle">Stored in this browser</span></div>
      {!trades.length && <div className="empty-activity"><ReceiptText size={24} /><p>Trades you make from now on will appear here with their cost basis.</p>
        <Link className="button" href="/markets">Find a market <ArrowRight size={14} /></Link></div>}
      {trades.map(row => <Link className="trade-activity-row" href={row.market ? "/markets/" + row.marketId : "/markets"} key={row.marketId}>
        <div><strong>{row.market?.terms.question ?? "Market #" + row.marketId}</strong>
          <span>{row.updatedAt ? new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(row.updatedAt)) : "Recorded entry"}</span></div>
        <div className="trade-activity-amounts">
          {row.yesCost > 0n && <span className="yes">Yes {formatUsdc(row.yesCost)}</span>}
          {row.noCost > 0n && <span className="no">No {formatUsdc(row.noCost)}</span>}
          <ArrowUpRight size={15} />
        </div>
      </Link>)}
    </section>}
  </>;
}
