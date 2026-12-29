import { emailFailure, emailJsonBody } from "../../../../../../server/email-auth-http.ts";
import { assertSameOrigin, emailOtpPurpose, sendEmailCode } from "../../../../../../server/email-auth.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = await emailJsonBody(request);
    const result = await sendEmailCode({
      email: typeof body.email === "string" ? body.email : "",
      purpose: emailOtpPurpose(body.purpose),
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return emailFailure(error);
  }
}
