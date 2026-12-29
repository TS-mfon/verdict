import { emailJsonBody, emailFailure } from "../../../../../server/email-auth-http.ts";
import { appOrigin, assertSameOrigin, sessionCookie, signUpEmail } from "../../../../../server/email-auth.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = await emailJsonBody(request);
    const result = await signUpEmail({
      email: typeof body.email === "string" ? body.email : "",
      password: typeof body.password === "string" ? body.password : "",
      name: typeof body.name === "string" ? body.name : "",
    }, appOrigin(request));
    if (result.verificationRequired) {
      return Response.json({ verificationRequired: true, email: result.email, session: null }, { headers: { "Cache-Control": "no-store" } });
    }
    const headers = new Headers({ "Cache-Control": "no-store", "Set-Cookie": sessionCookie(request, result.token) });
    return Response.json({ verificationRequired: false, session: result.session }, { headers });
  } catch (error) {
    return emailFailure(error);
  }
}
