import { publicConfig } from "../../../lib/server-config.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET() {
  const config = publicConfig();
  return Response.json({
    ok: true,
    service: "verdict",
    network: "stellar-testnet",
    commit: (process.env.VERCEL_GIT_COMMIT_SHA || process.env.GITHUB_SHA || "").slice(0, 7) || undefined,
    deployment: process.env.VERCEL_ENV || process.env.NODE_ENV || "development",
    vault: config.vault ? "configured" : "missing",
    genlayer: process.env.GENLAYER_CONTRACT_ADDRESS ? "configured" : "missing",
    testFunds: config.testFunds,
    time: new Date().toISOString(),
  }, {
    headers: { "Cache-Control": "no-store" },
  });
}
