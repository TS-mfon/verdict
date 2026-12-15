"use client";

import Link from "next/link";
import { ArrowDown, ArrowRight, ArrowUpRight, Fingerprint, Pause, Play, Sparkles, Wallet } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { MarketBoard } from "./market-board.tsx";
import { formatUsdc } from "../lib/amounts.ts";
import { shortAddress, useSession } from "./shell.tsx";

const chapters = [
  { label: "01 / Deposit", headline: ["One vault.", "Every market."], note: "Deposit USDC once on Stellar." },
  { label: "02 / Address", headline: ["Your own", "deposit address."], note: "One contract. A muxed address for every trader." },
  { label: "03 / Review", headline: ["Rules over", "opinions."], note: "GenLayer reads the published source and finalizes the result." },
  { label: "04 / Route", headline: ["Withdraw to", "any chain."], note: "Circle CCTP moves native USDC to Base or Arbitrum." },
  { label: "05 / Payout", headline: ["Winners paid", "immediately."], note: "Claim the moment the verdict lands on Stellar." },
  { label: "06 / Repeat", headline: ["The market", "settles itself."], note: "No oracle operator. No manual payout queue." },
];

const stages = [
  { label: "DEPOSIT", tone: "#7cf0c2", value: "+ USDC", detail: "one-time funding", image: "/landing/deposit.jpg" },
  { label: "STELLAR VAULT", tone: "#72d7ff", value: "1 contract", detail: "shared liquidity", image: "/landing/address.jpg" },
  { label: "YOUR ADDRESS", tone: "#b9a7ff", value: "W…", detail: "muxed deposit id", image: "/landing/route.jpg" },
  { label: "GENLAYER", tone: "#ffc46b", value: "REVIEW", detail: "source-grounded verdict", image: "/landing/review.jpg" },
  { label: "CCTP", tone: "#86a9ff", value: "BASE / ARB", detail: "native USDC out", image: "/landing/payout.jpg" },
  { label: "PAYOUT", tone: "#ff8fb8", value: "SETTLED", detail: "claim immediately", image: "/landing/repeat.jpg" },
];

type Node = { x: number; y: number; vx: number; vy: number; size: number; tone: string };

function rounded(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number) {
  const r = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  context.moveTo(x + r, y);
  context.arcTo(x + width, y, x + width, y + height, r);
  context.arcTo(x + width, y + height, x, y + height, r);
  context.arcTo(x, y + height, x, y, r);
  context.arcTo(x, y, x + width, y, r);
  context.closePath();
}

function drawDive(canvas: HTMLCanvasElement, position: number, pointer: { x: number; y: number }, reduced: boolean,
  images: HTMLImageElement[]) {
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(9_500_000 / Math.max(1, innerWidth * innerHeight)));
  const width = innerWidth;
  const height = innerHeight;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);

  const background = context.createRadialGradient(width * 0.52, height * 0.46, 20, width * 0.5, height * 0.52, Math.max(width, height) * 0.75);
  background.addColorStop(0, "#101b1b");
  background.addColorStop(0.45, "#080d10");
  background.addColorStop(1, "#050708");
  context.fillStyle = background;
  context.fillRect(0, 0, width, height);

  const now = performance.now() / 1000;
  for (let index = 0; index < 30; index++) {
    const seed = Math.sin(index * 91.7) * 0.5 + 0.5;
    const x = ((seed * width + now * (4 + seed * 9)) % (width + 80)) - 40;
    const y = (Math.cos(index * 53.3) * 0.5 + 0.5) * height;
    const glow = 0.025 + seed * 0.08;
    context.fillStyle = `rgba(156, 241, 211, ${glow})`;
    context.beginPath();
    context.arc(x, y, index % 7 === 0 ? 1.7 : 0.8, 0, Math.PI * 2);
    context.fill();
  }

  const base = Math.max(width, height) * 1.03;
  const whole = Math.floor(position);
  const fraction = position - whole;
  const centerX = width * 0.5 + pointer.x * (reduced ? 0 : 14);
  const centerY = height * 0.5 + pointer.y * (reduced ? 0 : 10);
  const ringCount = width < 760 ? 8 : 11;

  for (let depth = ringCount - 1; depth >= 0; depth--) {
    const stageIndex = ((whole + depth) % stages.length + stages.length) % stages.length;
    const stage = stages[stageIndex];
    const side = base * Math.pow(2, fraction - depth);
    if (side < 40 || side > Math.max(width, height) * 5.5) continue;
    const x = centerX - side / 2;
    const y = centerY - side / 2;
    const radius = Math.max(10, Math.min(52, side * 0.028));
    const ring = side / 2;

    context.save();
    context.beginPath();
    context.roundRect(x, y, side, side, radius);
    const cx = x + side / 2;
    const cy = y + side / 2;
    context.roundRect(cx - ring / 2, cy - ring / 2, ring, ring, radius * 0.58);
    context.clip("evenodd");
    context.globalAlpha = depth === 0 ? 0.96 : 0.82;

    const panel = context.createLinearGradient(x, y, x + side, y + side);
    panel.addColorStop(0, stageIndex % 2 === 0 ? "#101819" : "#111318");
    panel.addColorStop(0.52, "#090d0f");
    panel.addColorStop(1, "#07090b");
    context.fillStyle = panel;
    context.fillRect(x, y, side, side);

    const photo = images[stageIndex];
    if (photo?.complete && photo.naturalWidth > 0) {
      const scale = Math.max(side / photo.naturalWidth, side / photo.naturalHeight);
      const photoWidth = photo.naturalWidth * scale;
      const photoHeight = photo.naturalHeight * scale;
      context.save();
      context.globalAlpha = depth === 0 ? 0.82 : Math.max(0.34, 0.62 - depth * 0.028);
      context.drawImage(photo, x + (side - photoWidth) / 2, y + (side - photoHeight) / 2, photoWidth, photoHeight);
      context.restore();
      const veil = context.createLinearGradient(x, y, x, y + side);
      veil.addColorStop(0, "rgba(4,8,10,.38)");
      veil.addColorStop(0.52, "rgba(4,8,10,.55)");
      veil.addColorStop(1, "rgba(3,5,7,.88)");
      context.fillStyle = veil;
      context.fillRect(x, y, side, side);
    }

    const halo = context.createRadialGradient(cx, cy, ring * 0.22, cx, cy, side * 0.72);
    halo.addColorStop(0, "rgba(255,255,255,0.015)");
    halo.addColorStop(0.6, stage.tone + "18");
    halo.addColorStop(1, "rgba(0,0,0,0)");
    context.fillStyle = halo;
    context.fillRect(x, y, side, side);

    context.strokeStyle = stage.tone + "80";
    context.lineWidth = Math.max(1, side * 0.0011);
    context.beginPath();
    context.roundRect(x + 0.5, y + 0.5, side - 1, side - 1, radius);
    context.stroke();

    const ratio = side / base;
    const contentAlpha = depth === 0 ? (ratio <= 1.02 ? 1 : Math.max(0, 1 - (ratio - 1.02) * 6.5)) : 0;
    context.globalAlpha = contentAlpha;
    context.strokeStyle = "rgba(255,255,255,0.08)";
    context.beginPath();
    context.roundRect(cx - ring / 2, cy - ring / 2, ring, ring, radius * 0.58);
    context.stroke();

    const padding = side * 0.075;
    const small = Math.max(7, Math.min(10, side * 0.0125));
    const medium = Math.max(9, Math.min(18, side * 0.018));
    const large = Math.max(16, Math.min(Math.min(width, height) * 0.055, side * 0.048));
    context.textBaseline = "middle";

    context.fillStyle = stage.tone;
    context.font = `600 ${small}px "IBM Plex Mono", monospace`;
    context.letterSpacing = `${Math.max(1, side * 0.002)}px`;
    context.fillText(stage.label, x + padding, y + padding);

    context.fillStyle = "#f4f8f6";
    context.font = `500 ${large}px "Instrument Sans", sans-serif`;
    context.fillText(stage.value, x + padding, y + padding + large * 1.15);

    context.fillStyle = "rgba(232,240,237,0.47)";
    context.font = `400 ${medium}px "Instrument Sans", sans-serif`;
    context.fillText(stage.detail, x + padding, y + padding + large * 1.15 + medium * 1.45);

    const chartTop = y + side * 0.57;
    const chartLeft = x + side * 0.075;
    const chartWidth = side * 0.85;
    const chartHeight = side * 0.22;
    context.strokeStyle = "rgba(255,255,255,0.07)";
    context.lineWidth = 1;
    for (let line = 0; line < 4; line++) {
      const lineY = chartTop + (chartHeight / 3) * line;
      context.beginPath();
      context.moveTo(chartLeft, lineY);
      context.lineTo(chartLeft + chartWidth, lineY);
      context.stroke();
    }
    context.strokeStyle = stage.tone;
    context.lineWidth = Math.max(1.4, side * 0.0024);
    context.beginPath();
    for (let point = 0; point <= 64; point++) {
      const ratio = point / 64;
      const wave = Math.sin(ratio * 7.4 + stageIndex * 1.1) * 0.17
        + Math.sin(ratio * 17.7 + stageIndex * 0.7) * 0.06
        + ratio * 0.16;
      const px = chartLeft + ratio * chartWidth;
      const py = chartTop + chartHeight * (0.62 - wave);
      if (point === 0) context.moveTo(px, py);
      else context.lineTo(px, py);
    }
    context.stroke();

    const dotX = chartLeft + chartWidth;
    const dotY = chartTop + chartHeight * (0.62 - (Math.sin(7.4 + stageIndex * 1.1) * 0.17
      + Math.sin(17.7 + stageIndex * 0.7) * 0.06 + 0.16));
    context.fillStyle = stage.tone;
    context.shadowColor = stage.tone;
    context.shadowBlur = 18;
    context.beginPath();
    context.arc(dotX, dotY, Math.max(2, side * 0.006), 0, Math.PI * 2);
    context.fill();
    context.shadowBlur = 0;

    context.fillStyle = "rgba(255,255,255,0.36)";
    context.font = `500 ${small}px "IBM Plex Mono", monospace`;
    context.fillText("USDC / STELLAR", x + padding, y + side - padding);
    context.textAlign = "right";
    context.fillStyle = "rgba(255,255,255,0.23)";
    context.fillText(String(stageIndex + 1).padStart(2, "0"), x + side - padding, y + side - padding);
    context.textAlign = "left";
    context.restore();
  }

  const vignette = context.createRadialGradient(centerX, centerY, Math.min(width, height) * 0.18,
    centerX, centerY, Math.max(width, height) * 0.74);
  vignette.addColorStop(0, "rgba(0,0,0,0)");
  vignette.addColorStop(0.62, "rgba(0,0,0,.07)");
  vignette.addColorStop(1, "rgba(0,0,0,.62)");
  context.fillStyle = vignette;
  context.fillRect(0, 0, width, height);

  const core = Math.min(width, height) * 0.075;
  const coreGlow = context.createRadialGradient(centerX, centerY, 1, centerX, centerY, core * 2.5);
  coreGlow.addColorStop(0, "rgba(124,240,194,0.24)");
  coreGlow.addColorStop(0.45, "rgba(124,240,194,0.06)");
  coreGlow.addColorStop(1, "rgba(0,0,0,0)");
  context.fillStyle = coreGlow;
  context.fillRect(centerX - core * 2.5, centerY - core * 2.5, core * 5, core * 5);
  context.strokeStyle = "rgba(124,240,194,0.55)";
  context.lineWidth = 1;
  context.beginPath();
  context.arc(centerX, centerY, core, 0, Math.PI * 2);
  context.stroke();
  context.fillStyle = "#eafff7";
  context.font = '600 11px "IBM Plex Mono", monospace';
  context.textAlign = "center";
  context.fillText("VERDICT", centerX, centerY);
  context.textAlign = "left";
}

export function SignalDive() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const frame = useRef(0);
  const images = useRef<HTMLImageElement[]>([]);
  const position = useRef(3.4);
  const speed = useRef(0.045);
  const paused = useRef(false);
  const pointer = useRef({ x: 0, y: 0 });
  const [chapter, setChapter] = useState(1);
  const [prompted, setPrompted] = useState(false);
  const [pausedUi, setPausedUi] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const { owner, config, connect, connectPasskey, passkeyAvailable, account, walletMode } = useSession();

  useEffect(() => {
    images.current = stages.map(stage => {
      const image = new Image();
      image.decoding = "async";
      image.src = stage.image;
      return image;
    });
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const reduced = reducedMotion;
    let previous = performance.now();
    let visible = true;
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; }, { threshold: 0.01 });
    observer.observe(element.parentElement ?? element);

    const tick = (time: number) => {
      const delta = Math.min(0.05, (time - previous) / 1000);
      previous = time;
      if (!reduced && visible && !paused.current) {
        position.current += speed.current * delta;
        speed.current += (0.045 - speed.current) * Math.min(1, delta * 1.1);
      }
      const next = Math.floor(position.current / 2.15) % chapters.length;
      setChapter(current => current === next ? current : next);
      element.dataset.divePosition = position.current.toFixed(3);
      drawDive(element, position.current, pointer.current, reduced, images.current);
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);

    const onPointer = (event: PointerEvent) => {
      pointer.current = {
        x: (event.clientX / innerWidth - 0.5) * 2,
        y: (event.clientY / innerHeight - 0.5) * 2,
      };
    };
    const onLeave = () => { pointer.current = { x: 0, y: 0 }; };
    const onWheel = (event: WheelEvent) => {
      if (!visible) return;
      if (event.cancelable) event.preventDefault();
      setPrompted(true);
      if (reduced) {
        position.current += Math.max(-180, Math.min(180, event.deltaY)) * 0.0018;
        return;
      }
      paused.current = false;
      setPausedUi(false);
      speed.current = Math.max(-2.8, Math.min(2.8, speed.current + Math.max(-180, Math.min(180, event.deltaY)) * 0.0018));
    };
    let dragging = false;
    let lastY = 0;
    const down = (event: PointerEvent) => { dragging = true; lastY = event.clientY; element.setPointerCapture(event.pointerId); setPrompted(true); };
    const move = (event: PointerEvent) => {
      onPointer(event);
      if (dragging) {
        if (reduced) position.current += (lastY - event.clientY) * 0.006;
        else {
          paused.current = false;
          setPausedUi(false);
          speed.current = Math.max(-2.8, Math.min(2.8, speed.current + (lastY - event.clientY) * 0.006));
        }
      }
      lastY = event.clientY;
    };
    const up = () => { dragging = false; };
    const key = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("a,button,input,select,textarea,summary,[contenteditable=true]")) return;
      if (!visible) return;
      if (event.key === "ArrowDown" || event.key === "PageDown") {
        event.preventDefault();
        if (reduced) position.current += 0.9;
        else { paused.current = false; setPausedUi(false); speed.current = Math.min(2.8, speed.current + 0.9); }
        setPrompted(true);
      }
      if (event.key === "ArrowUp" || event.key === "PageUp") {
        event.preventDefault();
        if (reduced) position.current -= 0.9;
        else { paused.current = false; setPausedUi(false); speed.current = Math.max(-2.8, speed.current - 0.9); }
        setPrompted(true);
      }
      if (event.key === " ") {
        event.preventDefault();
        if (!reduced) {
          paused.current = !paused.current;
          setPausedUi(paused.current);
        }
        setPrompted(true);
      }
    };
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("pointerleave", onLeave);
    window.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", key);
    element.addEventListener("pointerdown", down);
    element.addEventListener("pointerup", up);
    element.addEventListener("pointercancel", up);
    element.dataset.inputReady = "true";
    return () => {
      cancelAnimationFrame(frame.current);
      observer.disconnect();
      delete element.dataset.inputReady;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", key);
      element.removeEventListener("pointerdown", down);
      element.removeEventListener("pointerup", up);
      element.removeEventListener("pointercancel", up);
    };
  }, [reducedMotion]);

  function jumpTo(index: number) {
    position.current = index * 2.15 + 0.08;
    setChapter(index);
    setPrompted(true);
  }

  function togglePause() {
    if (reducedMotion) return;
    paused.current = !paused.current;
    setPausedUi(paused.current);
    setPrompted(true);
  }

  const current = chapters[chapter];
  const nextStage = stages[(chapter + 1) % stages.length];
  return <section className="dive" aria-label="Verdict product tour">
    <a className="skip-link" href="#markets">Skip to markets</a>
    <canvas ref={canvas} className="dive-canvas" aria-hidden="true" />
    <div className="dive-shade top" aria-hidden="true" />
    <div className="dive-shade bottom" aria-hidden="true" />

    <header className="landing-nav">
      <div className="landing-links" aria-label="Product links">
        <a href="#markets">Markets</a>
        <a href="#how-it-works">How it settles</a>
        <Link href="/admin">Admin</Link>
      </div>
      <Link href="/" className="landing-wordmark" aria-label="Verdict home">
        <span>VERDICT</span>
        <small>STELLAR × GENLAYER</small>
      </Link>
      <div className="landing-actions">
        {owner ? <Link href="/portfolio" className="landing-wallet"><Wallet size={15} />{account ? formatUsdc(account.balance) + " USDC" : shortAddress(owner)}</Link>
          : <button className="landing-wallet" onClick={() => void connect()}><Wallet size={15} /> Connect</button>}
        <Link href="/markets" className="landing-cta">Explore markets <ArrowUpRight size={15} /></Link>
      </div>
    </header>

    <div className="dive-chapter">
      <div className="chapter-rule"><span /></div>
      <span className="chapter-label" aria-live="polite" aria-atomic="true">{current.label}</span>
      <h1>{current.headline.map((line, index) => <span className="chapter-line" key={current.label + index}>{line}</span>)}</h1>
      <p className="chapter-note">{current.note}</p>
    </div>

    <aside className="dive-cards" aria-label="Product facts">
      <Link href="/markets" className="dive-card next-card">
        <div className="dive-card-mark"><Sparkles size={18} /></div>
        <div><span className="eyebrow">NEXT IN THE LOOP</span><strong>{nextStage.value} <span className="next-stage-label">{nextStage.label.toLowerCase()}</span></strong>
          <small>{nextStage.detail} → the market clears itself</small></div>
        <ArrowRight size={17} />
      </Link>
      <div className="dive-card metric-card">
        <span className="eyebrow">ONE VAULT</span>
        <strong>∞ <small>deposit addresses</small></strong>
        <span>Every trader gets a muxed contract address. The liquidity stays pooled.</span>
      </div>
      {passkeyAvailable && !owner && <button className="dive-card passkey-card" onClick={() => void connectPasskey(true)}>
        <Fingerprint size={20} /><div><strong>No seed phrase</strong><small>Create a passkey account with sponsored Stellar fees</small></div>
      </button>}
    </aside>

    <nav className="dive-ruler" aria-label="Product chapters">
      {chapters.map((item, index) => <button type="button" key={item.label} className={index === chapter ? "active" : ""}
        aria-current={index === chapter ? "step" : undefined} aria-label={"Chapter " + item.label}
        onClick={() => jumpTo(index)}><span>{String(index + 1).padStart(2, "0")}</span><i /><b>{item.label}</b></button>)}
    </nav>

    <a className={"scroll-hint" + (prompted ? " gone" : "")} href="#how-it-works">
      <span className="mouse"><i /></span><span>SCROLL TO DIVE IN</span><small>click to skip ahead</small>
    </a>

    <div className="dive-micro"><span className="live-dot" />
      <button type="button" className="dive-toggle" onClick={togglePause} aria-pressed={pausedUi} disabled={reducedMotion}>
        {reducedMotion ? <Pause size={11} /> : pausedUi ? <Play size={11} /> : <Pause size={11} />}
        {reducedMotion ? "Reduced motion" : pausedUi ? "Paused" : "Auto-diving"}
      </button>
      <span className="dive-help">{prompted ? "drag, wheel, or arrow keys to steer" : "scroll, drag, or use the arrow keys"}</span>
    </div>
    {walletMode === "passkey" && owner && <div className="passkey-pill"><Fingerprint size={13} /> Passkey session</div>}
  </section>;
}

export function Landing() {
  return <>
    <SignalDive />
    <HowItWorks />
    <section id="markets" className="landing-markets">
      <MarketBoard />
    </section>
    <section className="closing-cta">
      <div><span className="eyebrow">THE VERDICT IS IN</span><h2>The market that settles itself.</h2>
        <p>Deposit once, trade outcomes, and receive USDC the moment the source is final.</p></div>
      <Link href="/markets" className="button primary">Find a market <ArrowRight size={17} /></Link>
    </section>
  </>;
}

function HowItWorks() {
  const steps = [
    { number: "01", title: "Deposit once", copy: "Send USDC to one Stellar vault. Your dashboard issues a unique W… deposit address backed by the same contract." },
    { number: "02", title: "Take a side", copy: "Buy YES or NO in a pool or AMM. Every price, position, and payout is read from the vault before you confirm." },
    { number: "03", title: "The source speaks", copy: "At review time GenLayer reads the published rules and source. UNDETERMINED is terminal, never silently retried into a different result." },
    { number: "04", title: "Get paid", copy: "The finalized verdict is written to Stellar. Winning balances unlock immediately and can leave through CCTP." },
  ];
  return <section id="how-it-works" className="how-section">
    <div className="how-intro"><span className="eyebrow">HOW THE LOOP CLOSES</span>
      <h2>No oracle committee.<br />No manual settlement desk.</h2>
      <p>Verdict binds every market to published terms, a review window, and an explicit fail-safe. The chain does the bookkeeping; GenLayer does the reading.</p></div>
    <div className="how-grid">{steps.map(step => <article key={step.number}>
      <span>{step.number}</span><h3>{step.title}</h3><p>{step.copy}</p>
    </article>)}</div>
    <div className="how-foot"><div><ArrowDown size={17} /> Built on Stellar Testnet with Circle CCTP and GenLayer StudioNext.</div>
      <Link href="/markets">Browse live questions <ArrowRight size={16} /></Link></div>
  </section>;
}
