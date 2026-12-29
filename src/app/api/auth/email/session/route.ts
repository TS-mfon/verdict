import { clearSessionCookie, emailTokenFrom, readEmailSession } from "../../../../../server/email-auth.ts";
import { emailFailure } from "../../../../../server/email-auth-http.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const current = await readEmailSession(request);
    const headers = new Headers({ "Cache-Control": "no-store" });
    if (!current && emailTokenFrom(request)) headers.set("Set-Cookie", clearSessionCookie(request));
    return Response.json({ session: current?.session ?? null }, { headers });
  } catch (error) {
    return emailFailure(error);
  }
}
