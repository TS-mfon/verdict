import { BodyTooLarge, readBoundedText } from "../../../lib/bounded-body.ts";
import { publicConfig } from "../../../lib/server-config.ts";
import { requestTestFunds, testFundsAvailable } from "../../../server/test-funds.ts";
import { StrKey } from "@stellar/stellar-sdk";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 2_048;

export async function POST(request: Request) {
  if (!testFundsAvailable()) {
    return Response.json({ error: "Test funds are not configured on this deployment." }, { status: 503 });
  }
  if (!publicConfig().vault) {
    return Response.json({ error: "The Stellar Testnet vault is not configured." }, { status: 503 });
  }
  let owner = "";
  try {
    const text = await readBoundedText(request.body, MAX_BODY_BYTES, AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]));
    const body = text ? JSON.parse(text) as { owner?: unknown } : {};
    owner = typeof body.owner === "string" ? body.owner.trim() : "";
  } catch (error) {
    return error instanceof BodyTooLarge
      ? Response.json({ error: "The test-funds request is too large." }, { status: 413 })
      : Response.json({ error: "Invalid test-funds request." }, { status: 400 });
  }
  if (!owner) return Response.json({ error: "Connect a Stellar wallet first." }, { status: 400 });
  if (!StrKey.isValidEd25519PublicKey(owner) && !StrKey.isValidContract(owner)) {
    return Response.json({ error: "Test funds support a valid Stellar account or passkey smart account." }, { status: 400 });
  }
  try {
    return Response.json(await requestTestFunds(owner));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    console.warn("Test funding failed.", error instanceof Error ? error.message : error);
    if (/requested recently/i.test(message)) {
      return Response.json({ error: message }, { status: 429, headers: { "Retry-After": "600" } });
    }
    if (/Register your passkey account/i.test(message)) {
      return Response.json({ error: message }, { status: 409 });
    }
    if (/cannot fund itself|valid Stellar wallet|valid Stellar account/i.test(message)) {
      return Response.json({ error: message }, { status: 400 });
    }
    return Response.json({ error: message || "Test funds are temporarily unavailable." }, { status: 503 });
  }
}
