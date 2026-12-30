"use client";

import { ArrowRight, ArrowUpRight, ChevronLeft } from "lucide-react";
import Link from "next/link";
import { Component, createRef, type PointerEvent as ReactPointerEvent } from "react";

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

function resetGlassTilt(element: HTMLElement | null) {
  if (!element) return;
  element.style.setProperty("--glass-rotate-x", "0deg");
  element.style.setProperty("--glass-rotate-y", "0deg");
  element.style.setProperty("--glass-glow-x", "50%");
  element.style.setProperty("--glass-glow-y", "38%");
  element.style.setProperty("--glass-glow", "0");
}

export class GlassMarketHero extends Component<Props, { definitions: boolean }> {
  state = { definitions: false };
  private stage = createRef<HTMLDivElement>();
  private openButton = createRef<HTMLButtonElement>();
  private backButton = createRef<HTMLButtonElement>();
  private focusTimer: number | undefined;

  componentDidMount() {
    window.addEventListener("keydown", this.onKeyDown);
  }

  componentWillUnmount() {
    window.removeEventListener("keydown", this.onKeyDown);
    this.clearFocusTimer();
  }

  private clearFocusTimer() {
    if (this.focusTimer !== undefined) {
      window.clearTimeout(this.focusTimer);
      this.focusTimer = undefined;
    }
  }

  private focusLater(target: HTMLButtonElement | null, delay: number) {
    this.clearFocusTimer();
    this.focusTimer = window.setTimeout(() => target?.focus(), delay);
  }

  private onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !this.state.definitions) return;
    event.preventDefault();
    this.closeDefinitions();
  };

  private tilt = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const element = this.stage.current;
    if (!element) return;
    const bounds = element.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width - 0.5;
    const y = (event.clientY - bounds.top) / bounds.height - 0.5;
    element.style.setProperty("--glass-rotate-x", `${(-y * 4.6).toFixed(2)}deg`);
    element.style.setProperty("--glass-rotate-y", `${(x * 6.4).toFixed(2)}deg`);
    element.style.setProperty("--glass-glow-x", `${((x + 0.5) * 100).toFixed(1)}%`);
    element.style.setProperty("--glass-glow-y", `${((y + 0.5) * 100).toFixed(1)}%`);
    element.style.setProperty("--glass-glow", "1");
  };

  private resetTilt = () => resetGlassTilt(this.stage.current);

  private showDefinitions = () => {
    this.setState({ definitions: true });
    resetGlassTilt(this.stage.current);
    this.focusLater(this.backButton.current, 280);
  };

  private closeDefinitions = () => {
    this.setState({ definitions: false });
    this.focusLater(this.openButton.current, 40);
  };

  private metric(label: string, value: number) {
    const { loading } = this.props;
    return <div className="glass-metric" key={label}>
      <span>{label}</span><strong>{loading ? "—" : value}</strong>
    </div>;
  }

  render() {
    const { definitions } = this.state;
    const { open, reviewing, settled, total, loading } = this.props;
    return <section className={"glass-hero" + (definitions ? " definitions-open" : "")} aria-labelledby="glass-market-title">
      <div ref={this.stage} className="glass-hero-stage" onPointerMove={this.tilt}
        onPointerLeave={this.resetTilt}>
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
                  <button ref={this.openButton} type="button" className="glass-primary" onClick={this.showDefinitions}
                    tabIndex={definitions ? -1 : 0}>How settlement works <ArrowRight size={16} /></button>
                  <a className="glass-secondary" href="#market-index" tabIndex={definitions ? -1 : 0}>Browse markets <ArrowUpRight size={15} /></a>
                </div>
              </div>
              <div className="glass-metrics" aria-label="Market status">
                {this.metric("Open", open)}
                {this.metric("Reviewing", reviewing)}
                {this.metric("Settled", settled)}
              </div>
            </div>
            <div className="glass-foot"><span>STELLAR VAULT</span><span>MUXED DEPOSIT ADDRESSES</span><span>USDC / CCTP</span><span>GENLAYER FINALITY</span></div>
          </div>

          <div className="glass-definitions" aria-hidden={!definitions} inert={definitions ? undefined : true}>
            <div className="glass-definition-head">
              <button ref={this.backButton} type="button" className="glass-back" onClick={this.closeDefinitions} tabIndex={definitions ? 0 : -1}>
                <ChevronLeft size={16} /> Back to markets
              </button>
              <span className="eyebrow">THE SETTLEMENT PATH</span>
            </div>
            <h2>Real-time settlement,<br />in five moves.</h2>
            <ol className="glass-term-list">{settlementTerms.map((item, index) => <li key={item.term}>
              <span>{String(index + 1).padStart(2, "0")}</span>
              <div><strong>{item.term}</strong><p>{item.copy}</p></div>
            </li>)}</ol>
            <Link className="glass-secondary glass-browse" href="#market-index" onClick={() => this.setState({ definitions: false })}>Back to the board <ArrowRight size={15} /></Link>
          </div>
        </div>
      </div>
    </section>;
  }
}
