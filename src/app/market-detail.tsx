"use client";

import Link from "next/link";
import { AlertTriangle, ArrowLeft, ArrowUpRight, Check, Clock3, Info, Link2, Star } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { xdr } from "@stellar/stellar-sdk";
import { canClaim, formatUsdc } from "../lib/amounts.ts";
import { stellarExplorer } from "../lib/config.ts";
import { compactUsd, displayTime, priceCents, sourceLabel, type PublicMarket } from "../lib/public.ts";
import { emptyPosition, i128, readMarket, readPosition, stellarAddress, u64, variant, type ChainMarket, type MarketPosition, type Side } from "../lib/stellar.ts";
import { meaningfulMarketFigures, parseTradeInput, quoteTrade, type TradeAction } from "../lib/trading.ts";
import { useWatchlist } from "../lib/watchlist.ts";
import { MarketChart } from "./charts.tsx";
import { useResource, useSession } from "./shell.tsx";
import { useMarketCloseWake } from "./use-close-wake.ts";

function useMarketState(id: string) {
  const { config, owner, revision } = useSession();
  const key = config.vault + ":" + id + ":" + owner;
  const [snapshot, setSnapshot] = useState<{ key: string; chain: ChainMarket | null; position: MarketPosition; error: string }>();
  useEffect(() => {
    if (!config.vault || !/^[1-9][0-9]{0,19}$/.test(id)) return;
    let active = true;
    let inFlight = false;
    async function refresh() {
      if (inFlight) return;
      inFlight = true;
      try {
        const [chain, position] = await Promise.all([readMarket(config, id), owner ? readPosition(config, owner, id) : emptyPosition]);
        if (active) setSnapshot({ key, chain, position, error: "" });
      } catch {
        if (active) setSnapshot(previous => ({
          key, chain: previous?.key === key ? previous.chain : null, position: previous?.key === key ? previous.position : emptyPosition,
          error: "We couldn’t refresh this market. Try again in a moment.",
        }));
      } finally { inFlight = false; }
    }
    void refresh();
    const timer = setInterval(refresh, 7_500);
    return () => { active = false; clearInterval(timer); };
  }, [config, owner, id, key, revision]);
  return snapshot?.key === key ? snapshot : { chain: null, position: emptyPosition, error: "" };
}

function ObservationChart({ value }: { value: number | undefined }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [samples, setSamples] = useState<{ at: number; yes: number }[]>([]);
  useEffect(() => {
    if (value === undefined) return;
    const at = Date.now();
    setSamples(previous => previous.at(-1)?.yes === value ? previous : [...previous.slice(-31), { at, yes: value }]);
  }, [value]);

  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context || samples.length < 2) return;
    const first = samples[0].at;
    const span = Math.max(1, samples.at(-1)!.at - first);
    const plot = (sample: typeof samples[number]) => [6 + (sample.at - first) * 668 / span, 8 + (100 - sample.yes) * 88 / 100] as const;
    context.clearRect(0, 0, 680, 104);
    context.strokeStyle = "#9ac6bb";
    context.lineWidth = 1;
    for (const y of [8, 52, 96]) { context.beginPath(); context.moveTo(6, y); context.lineTo(674, y); context.stroke(); }
    context.strokeStyle = "#08755a";
    context.lineWidth = 3;
    context.beginPath();
    context.moveTo(...plot(samples[0]));
    for (const sample of samples.slice(1)) context.lineTo(...plot(sample));
    context.stroke();
  }, [samples]);

  if (samples.length < 2) return null;
  return <figure className="observation-chart">
    <canvas ref={canvas} width={680} height={104} role="img" aria-label="Changes in the Yes figure during this visit" />
    <figcaption>Changes observed during this visit</figcaption>
  </figure>;
}

function MarketFigures({ market, chain }: { market: PublicMarket; chain: ChainMarket | null }) {
  const figures = meaningfulMarketFigures(chain);
  const trade = market.kind === "Amm";
  const sourceYes = priceCents(market.metadata?.yesPrice);
  const sourceNo = priceCents(market.metadata?.noPrice);
  const shown = figures ?? (sourceYes === undefined ? null : { yes: sourceYes, no: sourceNo ?? 100 - sourceYes });
  return <section className="panel market-figures">
    <h2>{figures ? (trade ? "Indicative share price" : "Share of stakes") : "Polymarket odds"}</h2>
    {shown ? <>
      <div className="figure-values">
        <div><span>Yes</span><strong>{shown.yes}{trade ? "¢" : "%"}</strong></div>
        <div><span>No</span><strong>{shown.no}{trade ? "¢" : "%"}</strong></div>
      </div>
      <div className="split-bar" aria-hidden="true"><span style={{ width: shown.yes + "%" }} /><span style={{ width: shown.no + "%" }} /></div>
      {figures ? <ObservationChart value={figures.yes} /> : <p className="subtle figures-note">Live source quote. The Stellar pool starts pricing when the first deposit arrives.</p>}
    </> : <p className="subtle">{chain ? "Prices appear once funds enter this market." : "Current figures are unavailable."}</p>}
    <div className="figure-footer">
      {chain && <span><strong>{formatUsdc(chain.collateral)}</strong> USDC in market</span>}
      <span><Clock3 size={15} /> Closes {displayTime(market.closesAt)}</span>
    </div>
  </section>;
}

function Rules({ market, chain }: { market: PublicMarket; chain: ChainMarket | null }) {
  const { config } = useSession();
  const hash = chain?.genlayerTx ?? market.genlayerTx;
  const outcome = chain?.outcome?.toUpperCase() ?? market.outcome;
  return <section className="panel rules">
    <h2>How the result is decided</h2>
    <p className="long-copy">{market.terms.resolution_rule}</p>
    <a className="text-link" href={market.terms.source_url} target="_blank" rel="noreferrer">{sourceLabel[market.terms.source_kind]} <ArrowUpRight size={14} /></a>
    <dl className="rules-dates">
      <div><dt>Trading closes</dt><dd>{displayTime(market.closesAt)}</dd></div>
      <div><dt>Result review starts</dt><dd>{displayTime(market.resolvesAt)}</dd></div>
      <div><dt>Refund deadline</dt><dd>{displayTime(market.resolveBy)}</dd></div>
    </dl>
    {outcome && <div className="final-result"><Check size={17} /> {outcome === "VOID" ? "Market cancelled" : outcome + " won"}</div>}
    {!outcome && Date.now() >= market.closesAt * 1000 && <p role="status">{market.state === "AWAITING_SETTLEMENT"
      ? "The result is confirmed. Payouts are being prepared." : "Waiting for a verified result."}</p>}
    <details><summary>When this market is refunded</summary>
      <p className="long-copy">{market.terms.void_rule}</p>
      <p>{market.kind === "Amm" ? "A cancelled market pays 0.50 USDC per share." : "If only one side receives stakes, participants can collect their stake back."}</p>
    </details>
    <details><summary>Receipts and source details</summary>
      <div className="receipt-links">
        {hash && config.genlayerExplorer && <a href={config.genlayerExplorer + hash.replace(/^0x/, "")} target="_blank" rel="noreferrer">Result receipt <ArrowUpRight size={14} /></a>}
        {market.sourceTxHash && <a href={stellarExplorer(market.sourceTxHash)} target="_blank" rel="noreferrer">Market creation <ArrowUpRight size={14} /></a>}
        {market.settlementTx && <a href={stellarExplorer(market.settlementTx)} target="_blank" rel="noreferrer">Stellar settlement <ArrowUpRight size={14} /></a>}
        {config.relay && <a href={stellarExplorer(config.relay, "account")} target="_blank" rel="noreferrer">Settlement relayer <ArrowUpRight size={14} /></a>}
      </div>
      <p className="subtle">Stellar accepts the finalized result from the configured relayer.</p>
      {hash && !config.genlayerExplorer && <code>Result {hash}</code>}
      {(chain?.evidenceHash || market.evidenceHash) && <code>Evidence {chain?.evidenceHash ?? market.evidenceHash}</code>}
      <code>Rules {market.termsHash}</code>
      {market.evidence && <pre>{market.evidence}</pre>}
    </details>
  </section>;
}

function Ticket({ initialSide, market, chain, position }: {
  initialSide: Side; market: PublicMarket; chain: ChainMarket | null; position: MarketPosition;
}) {
  const { owner, busy, account, connect, transact, reportError, walletRestoring } = useSession();
  const [side, setSide] = useState<Side>(initialSide);
  const [action, setAction] = useState<TradeAction>("Buy");
  const [amount, setAmount] = useState("");
  const [reviewed, setReview] = useState<{ owner: string; termsHash: string; quote: NonNullable<ReturnType<typeof quoteTrade>> }>();
  const [showConnect, setShowConnect] = useState(false);
  const trade = market.kind === "Amm";
  const selling = trade && action === "Sell";
  const input = parseTradeInput(amount);
  const outcome = chain ? chain.outcome?.toUpperCase() : market.outcome;
  const closed = Date.now() >= market.closesAt * 1000 || !!outcome;
  const current = side === "Yes" ? position.yes : position.no;
  const review = reviewed?.termsHash === market.termsHash && (!reviewed.owner || reviewed.owner === owner) ? reviewed.quote : undefined;
  const quote = review ?? quoteTrade(chain, side, action, input);
  const insufficient = !!owner && (selling ? input > current : !!account && input > account.balance);
  const eligible = !!chain && canClaim(market.kind, outcome, position, chain);
  const refund = outcome === "VOID" || (!trade && (outcome === "YES" ? chain?.yesTotal === 0n : chain?.noTotal === 0n));

  useEffect(() => {
    if (!reviewed) return;
    if (!review) setReview(undefined);
    else if (!reviewed.owner && owner) setReview({ ...reviewed, owner });
  }, [owner, review, reviewed]);

  async function place() {
    if (!review) {
      if (quote && !insufficient) setReview({ owner: owner ?? "", termsHash: market.termsHash, quote });
      else if (!owner) setShowConnect(true);
      return;
    }
    if (!owner) { setShowConnect(true); return; }
    try {
      if (!chain || input <= 0n) throw new Error("Current market information is unavailable. Review your order again.");
      if (Date.now() >= market.closesAt * 1000 || outcome) throw new Error("Trading has closed for this market.");
      const args = [stellarAddress(owner), u64(market.id), variant(side), i128(input)];
      if (trade) await transact(action.toLowerCase(), selling ? "Sale" : "Purchase", ...args, i128(review.minimum));
      else await transact("stake", "Prediction", ...args);
      setAmount("");
      setReview(undefined);
    } catch (error) { reportError(error, "We could not complete this order."); }
  }

  async function collect(method: string, label: string, args: () => xdr.ScVal[]) {
    try { await transact(method, label, ...args()); }
    catch (error) { reportError(error, "We could not complete this request."); }
  }

  useEffect(() => {
    if (!showConnect || owner || walletRestoring) return;
    setShowConnect(false);
    void connect({ redirect: false, quiet: true }).catch(() => {});
  }, [connect, owner, showConnect, walletRestoring]);

  return <aside className="panel trade-panel" id="order" aria-label="Market trading">
    <h2>{trade ? "Trade shares" : "Make a prediction"}</h2>
    {owner && <div className="ticket-balance"><span>{selling ? "You own" : "Available to spend"}</span>
      <strong>{selling ? formatUsdc(current) + " shares" : account ? formatUsdc(account.balance) + " USDC" : "Checking balance…"}</strong></div>}
    {!closed && owner && position.yes + position.no > 0n && <div className="ticket-balance ticket-position">
      <span>Your position</span><strong>{formatUsdc(position.yes)} Yes · {formatUsdc(position.no)} No</strong></div>}
    {!closed && <>
      {trade && <div className="filters trade-tabs" aria-label="Trade direction">{(["Buy", "Sell"] as const).map(value => <button
        className={action === value ? "selected" : ""} aria-pressed={action === value} key={value} disabled={!!busy}
        onClick={() => { setAction(value); setAmount(""); setReview(undefined); }}>{value}</button>)}</div>}
      <div className="side-choice" aria-label="Outcome">{(["Yes", "No"] as const).map(value => <button
        aria-pressed={side === value} className={value.toLowerCase() + (side === value ? " selected" : "")} key={value} disabled={!!busy}
        onClick={() => { setSide(value); setReview(undefined); }}>{value}</button>)}</div>
      <label>{selling ? "Shares to sell" : "Amount in USDC"}<input inputMode="decimal" placeholder="0.00" value={amount} disabled={!!busy}
        onChange={event => { setAmount(event.target.value); setReview(undefined); }} /></label>
      {amount.trim() && input === 0n && <p className="subtle">Enter an amount greater than zero.</p>}
      {quote && <dl className="ticket-summary">
        {!selling && <div><dt>You pay</dt><dd>{formatUsdc(quote.pay)} USDC</dd></div>}
        {trade && !selling && <div><dt>Estimated shares</dt><dd>{formatUsdc(quote.shares)}</dd></div>}
        {selling ? <div><dt>Estimated proceeds</dt><dd>{formatUsdc(quote.receive)} USDC</dd></div>
          : <div className="ticket-payout"><dt>{trade ? "Payout if correct" : "Estimated payout if correct"}</dt><dd>{formatUsdc(quote.payout)} USDC</dd></div>}
        {!!review && trade && <div><dt>{selling ? "Minimum you receive" : "Minimum shares"}</dt><dd>{formatUsdc(review.minimum)}{selling ? " USDC" : ""}</dd></div>}
      </dl>}
      {!trade && <p className="subtle"><Info size={14} /> Payouts can change as people add to the pool.</p>}
      {insufficient && <p className="inline-error">{selling ? "You own fewer shares than this." : "Add funds to cover this amount."}</p>}
      <button className="button primary full" disabled={walletRestoring || !!busy || (owner ? !review && (!quote || insufficient) : !!amount && !quote)}
        onClick={() => void place()}>{walletRestoring ? "Restoring account…" : review ? owner ? selling ? "Confirm sale" : trade ? "Confirm purchase" : "Confirm prediction" : "Connect to continue"
          : !quote && !owner ? "Connect account" : selling ? "Review sale" : trade ? "Review purchase" : "Review prediction"}</button>
      {review && <button className="text-link plain-button" disabled={!!busy} onClick={() => setReview(undefined)}>Edit amount</button>}
      {!selling && <Link href="/portfolio?view=add" className="text-link">Add test funds</Link>}
    </>}
    {closed && <p>{outcome ? "This market has settled." : market.state === "UNDETERMINED"
      ? "GenLayer finalized an undetermined review. Refunds open after the published deadline." : "Trading has closed. Check back for the result."}</p>}
    {closed && !owner && <button className="button full" onClick={() => void connect()}>Connect to see your position</button>}
    {closed && !!owner && position.yes + position.no > 0n && <div className="ticket-balance"><span>Your position</span>
      <strong>{formatUsdc(position.yes)} Yes · {formatUsdc(position.no)} No</strong></div>}
    {eligible && <button className="button primary full" disabled={!!busy}
      onClick={() => void collect("claim", refund ? "Refund" : "Payout", () => [stellarAddress(owner), u64(market.id)])}>{refund ? "Collect refund" : "Collect payout"}</button>}
    {trade && owner === chain?.creator && outcome && !chain?.lpClaimed && <button className="button full" disabled={!!busy}
      onClick={() => void collect("claim_lp", "Pool balance", () => [u64(market.id)])}>Collect pool balance</button>}
    {closed && chain && !outcome && owner && Date.now() >= market.resolveBy * 1000 && <button className="button full" disabled={!!busy}
      onClick={() => void collect("void_expired", "Refund request", () => [u64(market.id)])}>Request market refund</button>}
  </aside>;
}

export function MarketDetail({ id, initialSide }: { id: string; initialSide: Side }) {
  const { config } = useSession();
  const { watching, toggle } = useWatchlist();
  const [copied, setCopied] = useState(false);
  const { data, error } = useResource<PublicMarket[]>("/api/markets", 7_000, "verdict:market-catalog");
  useMarketCloseWake(data);
  const market = data?.find(item => item.id === id);
  const live = useMarketState(id);
  const chain = live.chain && market && live.chain.termsHash === market.termsHash && live.chain.kind === market.kind &&
    live.chain.closesAt === market.closesAt && live.chain.resolveBy === market.resolveBy ? live.chain : null;
  const sourceYes = priceCents(market?.metadata?.yesPrice);
  const sourceNo = priceCents(market?.metadata?.noPrice);
  const onChainFigures = meaningfulMarketFigures(chain);
  const figures = onChainFigures
    ?? (sourceYes === undefined ? null : { yes: sourceYes, no: sourceNo ?? 100 - sourceYes });
  const sourceBacked = !onChainFigures && sourceYes !== undefined;
  const settled = !!(chain?.outcome ?? market?.outcome);
  const closed = !!market && (settled || Date.now() >= market.closesAt * 1000);
  async function share() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      window.prompt("Copy this market link", window.location.href);
    }
  }
  return <>
    <Link className="back-link" href="/markets"><ArrowLeft size={16} /> All markets</Link>
    {!market && <section className="empty-state"><h1>{error ? "Market unavailable" : data ? "Market not found" : "Loading market…"}</h1>{error && <p role="alert">{error}</p>}</section>}
    {market && <>
      <div className="detail-topline"><div className="type-tag">{market.kind === "Amm" ? "Trade shares" : "Prediction pool"}</div>
        <div className="detail-topline-actions">
          <button type="button" className={"watch-button" + (watching.has(market.id) ? " on" : "")}
            aria-pressed={watching.has(market.id)} aria-label={watching.has(market.id) ? "Stop watching this market" : "Watch this market"}
            onClick={() => toggle(market.id)}><Star size={16} fill={watching.has(market.id) ? "currentColor" : "none"} /></button>
          <button type="button" className="share-button" onClick={() => void share()}><Link2 size={15} />{copied ? "Link copied" : "Share"}</button>
          <span className={"market-state" + (closed ? " closed" : "")}><i />{settled ? "Settled" : market.state === "UNDETERMINED"
            ? "Undetermined" : closed ? "Reviewing" : "Trading open"}</span>
        </div></div>
      <div className="page-heading detail-heading"><div>
        <h1>{market.terms.question}</h1>
        <div className="detail-meta"><span>{sourceLabel[market.terms.source_kind]}</span><span>Closes {displayTime(market.closesAt)}</span>
          {chain && <span>{formatUsdc(chain.collateral)} USDC in market</span>}
          {compactUsd(market.metadata?.volume24hr) && <span>{compactUsd(market.metadata?.volume24hr)} 24h volume</span>}
          {compactUsd(market.metadata?.liquidity) && <span>{compactUsd(market.metadata?.liquidity)} liquidity</span>}
          {priceCents(market.metadata?.yesPrice) !== undefined && <span>Polymarket Yes {priceCents(market.metadata?.yesPrice)}¢</span>}</div></div>
        {figures && <div className="detail-probability" aria-label={"Yes probability " + figures.yes + (market.kind === "Amm" ? " cents" : " percent")}>
          <span>{market.kind === "Amm" ? "YES PRICE" : sourceBacked ? "YES ODDS" : "YES SHARE"}</span>
          <strong>{figures.yes}<small>{market.kind === "Amm" || sourceBacked ? "¢" : "%"}</small></strong>
          <div className="detail-side-links"><Link href={"?side=yes#order"}>Yes</Link><Link href={"?side=no#order"}>No</Link></div>
        </div>}
      </div>
      {live.error && <p className="inline-error" role="alert">{live.error}</p>}
      {market.error && <div className="resolution-warning" role="status"><AlertTriangle size={17} /><div><strong>{market.state === "UNDETERMINED"
        ? "The review is final and undetermined" : "Resolution needs another verified pass"}</strong>
        <span>{market.error}</span></div></div>}
      <div className="detail-grid market-detail-grid">
        <MarketFigures key={id} market={market} chain={chain} />
        <MarketChart marketId={market.id} />
        <Ticket key={config.vault + ":" + id + ":" + initialSide} market={market} chain={chain} position={live.position} initialSide={initialSide} />
        <Rules market={market} chain={chain} />
      </div>
    </>}
  </>;
}
