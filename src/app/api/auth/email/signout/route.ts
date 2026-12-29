import { assertSameOrigin, clearSessionCookie, signOutEmail } from "../../../../../server/email-auth.ts";
import { emailFailure } from "../../../../../server/email-auth-http.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await signOutEmail(request);
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store", "Set-Cookie": clearSessionCookie(request) } });
  } catch (error) {
    return emailFailure(error);
  }
}
