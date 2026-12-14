import { publicConfig } from "../../../lib/server-config.ts";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(publicConfig());
}
