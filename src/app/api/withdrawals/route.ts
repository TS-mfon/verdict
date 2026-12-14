import { StrKey } from "@stellar/stellar-sdk";
import { publicConfig } from "../../../lib/server-config.ts";
import { JournalDeploymentMismatch } from "../../../server/journal.ts";
import { openJournal, type JournalStore } from "../../../server/journal-store.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const owner = new URL(request.url).searchParams.get("owner") ?? "";
  if (!StrKey.isValidEd25519PublicKey(owner) && !StrKey.isValidContract(owner)) {
    return Response.json({ error: "Provide a Stellar account or smart account." }, { status: 400 });
  }
  const { vault } = publicConfig();
  if (!vault) return Response.json({ error: "Configure the Stellar vault." }, { status: 503 });
  let journal: JournalStore | undefined;
  try {
    journal = openJournal();
    await journal.bindVault(vault);
    return Response.json(await journal.listWithdrawalsByOwner(owner));
  } catch (error) {
    if (error instanceof JournalDeploymentMismatch) return Response.json({ error: error.message }, { status: 503 });
    console.error("The withdrawal journal could not be read.", error instanceof Error ? error.message : error);
    return Response.json({ error: "Withdrawal activity is temporarily unavailable. Try again shortly." }, { status: 503 });
  } finally {
    await journal?.close();
  }
}
