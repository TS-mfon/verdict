import { emailFailure, emailJsonBody } from "../../../../../../server/email-auth-http.ts";
import { assertSameOrigin, emailOtpPurpose, sessionCookie, verifyEmailCode } from "../../../../../../server/email-auth.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = await emailJsonBody(request);
    const result = await verifyEmailCode({
      email: typeof body.email === "string" ? body.email : "",
      otp: typeof body.otp === "string" ? body.otp : "",
      purpose: emailOtpPurpose(body.purpose),
      password: typeof body.password === "string" ? body.password : undefined,
    });
    return Response.json({ session: result.session }, {
      headers: { "Cache-Control": "no-store", "Set-Cookie": sessionCookie(request, result.token) },
    });
  } catch (error) {
    return emailFailure(error);
  }
}
