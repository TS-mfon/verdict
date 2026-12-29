import { emailFailure, emailJsonBody } from "../../../../../server/email-auth-http.ts";
import { assertSameOrigin, bindEmailOwner } from "../../../../../server/email-auth.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = await emailJsonBody(request);
    const owner = typeof body.owner === "string" ? body.owner.trim() : "";
    const session = await bindEmailOwner(request, owner);
    return Response.json({ session }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return emailFailure(error);
  }
}
