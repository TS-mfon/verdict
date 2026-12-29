import { emailJsonBody, emailFailure } from "../../../../../server/email-auth-http.ts";
import { assertSameOrigin, sessionCookie, signInEmail } from "../../../../../server/email-auth.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = await emailJsonBody(request);
    const result = await signInEmail({
      email: typeof body.email === "string" ? body.email : "",
      password: typeof body.password === "string" ? body.password : "",
    });
    return Response.json({ session: result.session }, {
      headers: { "Cache-Control": "no-store", "Set-Cookie": sessionCookie(request, result.token) },
    });
  } catch (error) {
    return emailFailure(error);
  }
}
