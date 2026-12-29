import { emailFailure, emailJsonBody } from "../../../../../../server/email-auth-http.ts";
import { assertSameOrigin, sendEmailLoginCode } from "../../../../../../server/email-auth.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = await emailJsonBody(request);
    const result = await sendEmailLoginCode({ email: typeof body.email === "string" ? body.email : "" });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return emailFailure(error);
  }
}
