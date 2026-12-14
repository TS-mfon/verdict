"use client";

import { ArrowRight, ArrowUpRight, ChevronLeft } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

const settlementTerms = [
  { term: "Terms first", copy: "Every question pins its source, close time, review window, resolution rule, and void rule before trading opens." },
  { term: "GenLayer reads", copy: "At review time GenLayer checks the published source against the canonical rules and returns one final verdict." },
  { term: "A final verdict stays final", copy: "Pending can resolve later. A failed or undetermined review is terminal, never quietly re-rolled into another answer." },
  { term: "Stellar settles", copy: "The verified verdict lands in the vault. The market closes and the winning payout path opens." },
  { term: "Winners move immediately", copy: "Winning balances unlock at settlement. Native USDC can leave through CCTP to Base, Arbitrum, or another Stellar wallet." },
];

type Props = {
  open: number;
  reviewing: number;
  settled: number;
  total: number;
  loading: boolean;
};

function resetTilt(element: HTMLElement | null) {
  if (!element) return;
  element.style.setProperty("--glass-rotate-x", "0deg");
  element.style.setProperty("--glass-rotate-y", "0deg");
  element.style.setProperty("--glass-glow-x", "50%");
  element.style.setProperty("--glass-glow-y", "38%");
  element.style.setProperty("--glass-glow", "0");
}

export function GlassMarketHero({ open, reviewing, settled, total, loading }: Props) {
  const [definitions, setDefinitions] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);

  function tilt(event: React.PointerEvent<HTMLDivElement>) {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const element = stage.current;
    if (!element) return;
    const bounds = element.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width - 0.5;
    const y = (event.clientY - bounds.top) / bounds.height - 0.5;
    element.style.setProperty("--glass-rotate-x", `${(-y * 4.6).toFixed(2)}deg`);
    element.style.setProperty("--glass-rotate-y", `${(x * 6.4).toFixed(2)}deg`);
    element.style.setProperty("--glass-glow-x", `${((x + 0.5) * 100).toFixed(1)}%`);
    element.style.setProperty("--glass-glow-y", `${((y + 0.5) * 100).toFixed(1)}%`);
    element.style.setProperty("--glass-glow", "1");
  }

  function showDefinitions() {
    setDefinitions(true);
    resetTilt(stage.current);
    window.setTimeout(() => backButton.current?.focus(), 280);
  }

  function showOverview() {
    setDefinitions(false);
    window.setTimeout(() => openButton.current?.focus(), 40);
  }

  useEffect(() => {
    if (!definitions) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setDefinitions(false);
      window.setTimeout(() => openButton.current?.focus(), 40);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [definitions]);

  const metric = (label: string, value: number) => <div className="glass-metric" key={label}>
    <span>{label}</span><strong>{loading ? "—" : value}</strong>
  </div>;

  return <section className={"glass-hero" + (definitions ? " definitions-open" : "")} aria-labelledby="glass-market-title">
    <div ref={stage} className="glass-hero-stage" onPointerMove={tilt}
      onPointerLeave={() => resetTilt(stage.current)}>
      <div className="glass-hero-panel">
        <div className="glass-shards" aria-hidden="true">
          <span className="glass-shard shard-a" />
          <span className="glass-shard shard-b" />
          <span className="glass-shard shard-c" />
        </div>

        <div className="glass-scene" aria-hidden={definitions} inert={definitions ? true : undefined}>
          <div className="glass-kicker"><span><i />MARKET INDEX</span><span>{loading ? "READING STELLAR" : total + " LISTED"}</span></div>
          <div className="glass-layout">
            <div className="glass-copy">
              <span className="eyebrow">SELF-SETTLING PREDICTION MARKETS</span>
              <h1 id="glass-market-title">Prediction markets</h1>
              <p>Read the rulebook, take a side, and let the source settle it. One Stellar vault funds every question; GenLayer writes the final verdict.</p>
              <div className="glass-actions">
                <button ref={openButton} type="button" className="glass-primary" onClick={showDefinitions}
                  tabIndex={definitions ? -1 : 0}>How settlement works <ArrowRight size={16} /></button>
                <a className="glass-secondary" href="#market-index" tabIndex={definitions ? -1 : 0}>Browse markets <ArrowUpRight size={15} /></a>
              </div>
            </div>
            <div className="glass-metrics" aria-label="Market status">
              {metric("Open", open)}
              {metric("Reviewing", reviewing)}
              {metric("Settled", settled)}
            </div>
          </div>
          <div className="glass-foot"><span>STELLAR VAULT</span><span>MUXED DEPOSIT ADDRESSES</span><span>USDC / CCTP</span><span>GENLAYER FINALITY</span></div>
        </div>

        <div className="glass-definitions" aria-hidden={!definitions} inert={definitions ? undefined : true}>
          <div className="glass-definition-head">
            <button ref={backButton} type="button" className="glass-back" onClick={showOverview} tabIndex={definitions ? 0 : -1}>
              <ChevronLeft size={16} /> Back to markets
            </button>
            <span className="eyebrow">THE SETTLEMENT PATH</span>
          </div>
          <h2>Real-time settlement,<br />in five moves.</h2>
          <ol className="glass-term-list">{settlementTerms.map((item, index) => <li key={item.term}>
            <span>{String(index + 1).padStart(2, "0")}</span>
            <div><strong>{item.term}</strong><p>{item.copy}</p></div>
          </li>)}</ol>
          <Link className="glass-secondary glass-browse" href="#market-index" onClick={() => setDefinitions(false)}>Back to the board <ArrowRight size={15} /></Link>
        </div>
      </div>
    </div>
  </section>;
}
