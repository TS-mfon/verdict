import { createHash, createHmac } from "node:crypto";
import { Keypair, rpc, StrKey } from "@stellar/stellar-sdk";
import { BodyTooLarge, readBoundedText } from "../../../lib/bounded-body.ts";
import { SMART_ACCOUNT_DEFAULTS, TESTNET_RPC } from "../../../lib/config.ts";
import {
  RelayerPolicyError, maxResourceFeeFromEnv, parseRelayBody, type RelayBody,
} from "../../../lib/relayer-policy.ts";
import { sponsorLocally, type RelayerServer } from "../../../lib/stellar-relayer.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

const MAX_BODY_BYTES = 64_000;
const UPSTREAM_TIMEOUT_MS = 285_000;
const RETRYABLE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);
const DEFAULT_UPSTREAM = "https://smart-account-relayer-proxy.sdf-ecosystem.workers.dev";
const MAX_UPSTREAM_ATTEMPTS = 3;

let rpcCache: { url: string; server: rpc.Server } | undefined;
const smartAccountChecks = new Map<string, boolean>();
const sponsorKeyCache = new Map<string, Keypair>();

function sponsorKey(secret: string) {
  const cached = sponsorKeyCache.get(secret);
  if (cached) return cached;
  const base = Keypair.fromSecret(secret);
  const seed = createHmac("sha256", Buffer.from(base.rawSecretKey())).update("verdict-sponsor-v1").digest().subarray(0, 32);
  const derived = Keypair.fromRawEd25519Seed(seed);
  sponsorKeyCache.set(secret, derived);
  return derived;
}

function upstreamUrl() {
  const configured = (process.env.SMART_ACCOUNT_RELAYER_UPSTREAM_URL
    || process.env.NEXT_PUBLIC_SMART_ACCOUNT_RELAYER_URL
    || "").trim();
  const absolute = /^https?:\/\//i.test(configured) ? configured : DEFAULT_UPSTREAM;
  return absolute.replace(/\/+$/, "");
}

function relayerRpcUrl() {
  return process.env.STELLAR_RPC_URL || process.env.NEXT_PUBLIC_STELLAR_RPC_URL || TESTNET_RPC;
}

function relayerServer(): RelayerServer {
  const url = relayerRpcUrl();
  if (!rpcCache || rpcCache.url !== url) {
    rpcCache = {
      url,
      server: new rpc.Server(url, { timeout: 30_000, allowHttp: url.startsWith("http://") }),
    };
  }
  return rpcCache.server;
}

function accountWasmHash() {
  return (process.env.SMART_ACCOUNT_WASM_HASH
    || process.env.NEXT_PUBLIC_SMART_ACCOUNT_WASM_HASH
    || SMART_ACCOUNT_DEFAULTS.accountWasmHash).toLowerCase();
}

async function verifySmartAccount(contractId: string) {
  if (!StrKey.isValidContract(contractId)) return false;
  const cached = smartAccountChecks.get(contractId);
  if (cached !== undefined) return cached;
  try {
    const wasm = await relayerServer().getContractWasmByContractId(contractId);
    const hash = createHash("sha256").update(wasm).digest("hex");
    const verified = hash === accountWasmHash();
    if (smartAccountChecks.size >= 500) smartAccountChecks.clear();
    smartAccountChecks.set(contractId, verified);
    return verified;
  } catch (error) {
    console.warn("Smart account wasm verification failed.", error instanceof Error ? error.message.slice(0, 200) : "unknown");
    return false;
  }
}

function sameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || new URL(request.url).host;
    const expected = new URL(request.url);
    expected.host = host;
    expected.protocol = request.headers.get("x-forwarded-proto") || expected.protocol.replace(":", "");
    return origin === expected.origin;
  } catch {
    return false;
  }
}

function upstreamError(status: number, body: unknown, fallback: string) {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : undefined;
  const message = typeof record?.error === "string" ? record.error
    : typeof record?.message === "string" ? record.message : fallback;
  return Response.json({ success: false, error: message }, { status });
}

function causeCode(error: unknown) {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return "";
}

async function sponsor(body: Extract<RelayBody, { func: string }>) {
  const secret = (process.env.SMART_ACCOUNT_RELAYER_SECRET || process.env.STELLAR_RELAYER_SECRET || "").trim();
  if (!secret) return undefined;
  let keypair: Keypair;
  try {
    keypair = Keypair.fromSecret(secret);
  } catch {
    try {
      keypair = sponsorKey(secret);
    } catch {
      console.error("The server sponsor signing key is not a valid Stellar secret.");
      return Response.json({ success: false, error: "Sponsorship is not configured correctly on this deployment." }, { status: 500 });
    }
  }
  const vault = process.env.NEXT_PUBLIC_STELLAR_VAULT ?? "";
  try {
    const result = await sponsorLocally(body, {
      server: relayerServer(),
      keypair,
      policy: { vault, accountWasmHash: accountWasmHash(), verifySmartAccount },
      maxResourceFee: maxResourceFeeFromEnv(),
    });
    return Response.json(result, { status: result.success ? 200 : 409 });
  } catch (error) {
    if (error instanceof RelayerPolicyError) {
      return Response.json({ success: false, error: error.message }, { status: error.status });
    }
    console.error("Unexpected sponsorship failure.", error instanceof Error ? error.message.slice(0, 240) : "unknown");
    return Response.json({ success: false, error: "The sponsorship service is unavailable right now. Try again in a moment." }, { status: 503 });
  }
}

async function forwardToUpstream(body: RelayBody) {
  let upstream: Response | undefined;
  const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  for (let attempt = 0; attempt < MAX_UPSTREAM_ATTEMPTS; attempt += 1) {
    try {
      upstream = await fetch(upstreamUrl(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
        cache: "no-store",
      });
      break;
    } catch (error) {
      const code = causeCode(error);
      if (attempt < MAX_UPSTREAM_ATTEMPTS - 1 && !signal.aborted && RETRYABLE_CODES.has(code)) {
        await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
        continue;
      }
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      console.warn("Passkey relayer upstream request failed.", timedOut ? "timeout" : [code, error instanceof Error ? error.message : String(error)].filter(Boolean).join(" "));
      return Response.json({
        success: false,
        error: timedOut ? "The passkey relayer took too long to respond. Try again in a moment." : "The passkey relayer is unavailable right now. Try again in a moment.",
      }, { status: timedOut ? 504 : 502 });
    }
  }
  if (!upstream) {
    return Response.json({ success: false, error: "The passkey relayer is unavailable right now. Try again in a moment." }, { status: 502 });
  }

  const text = await upstream.text().catch(() => "");
  let parsed: unknown = undefined;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  if (!parsed) {
    return upstreamError(upstream.status >= 400 ? upstream.status : 502, undefined, "The passkey relayer returned an unreadable response.");
  }
  if (upstream.status === 403 && (parsed as { error?: string }).error === "Origin is not allowed") {
    return Response.json({ success: false, error: "The passkey relayer rejected this deployment origin." }, { status: 502 });
  }
  return Response.json(parsed, { status: upstream.status });
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) {
    return Response.json({ success: false, error: "Cross-origin relayer requests are not allowed." }, { status: 403 });
  }
  let body: RelayBody;
  try {
    const text = await readBoundedText(request.body, MAX_BODY_BYTES, AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]));
    body = parseRelayBody(text);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return Response.json({ success: false, error: "The relayer request is too large." }, { status: 413 });
    }
    if (error instanceof RelayerPolicyError) {
      return Response.json({ success: false, error: error.message }, { status: error.status });
    }
    return Response.json({ success: false, error: "Invalid relayer request." }, { status: 400 });
  }

  if ("func" in body) {
    const sponsored = await sponsor(body);
    if (sponsored) return sponsored;
  }
  return forwardToUpstream(body);
}
