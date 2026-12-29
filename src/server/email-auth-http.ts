import { BodyTooLarge, readBoundedText } from "../lib/bounded-body.ts";
import { EmailAuthError } from "./email-auth.ts";

export async function emailJsonBody(request: Request, limit = 4_096): Promise<Record<string, unknown>> {
  try {
    const text = await readBoundedText(request.body, limit, AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]));
    const body = text ? JSON.parse(text) as unknown : {};
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  } catch (error) {
    if (error instanceof BodyTooLarge) throw new EmailAuthError("The request is too large.", 413);
    throw new EmailAuthError("Invalid request body.", 400);
  }
}

export function emailFailure(error: unknown) {
  if (error instanceof EmailAuthError) {
    return Response.json({ error: error.message }, { status: error.status, headers: { "Cache-Control": "no-store" } });
  }
  console.error("Email auth route failed.", error instanceof Error ? error.message.slice(0, 200) : "unknown error");
  return Response.json({ error: "Email sign-in is temporarily unavailable. Try again shortly." }, { status: 503, headers: { "Cache-Control": "no-store" } });
}
