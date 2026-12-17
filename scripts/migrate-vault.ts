import { StrKey } from "@stellar/stellar-sdk";
import { openJournal } from "../src/server/journal-store.ts";

function option(name: string) {
  const prefix = `--${name}=`;
  return process.argv.find(argument => argument.startsWith(prefix))?.slice(prefix.length);
}

async function main() {
  const vault = (option("vault") ?? process.env.NEXT_PUBLIC_STELLAR_VAULT ?? "").trim();
  if (!StrKey.isValidContract(vault)) throw new Error("Pass --vault=<deployed Stellar contract address> or configure NEXT_PUBLIC_STELLAR_VAULT.");
  const journal = openJournal();
  try {
    const summary = await journal.migrateVault(vault);
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await journal.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Vault migration failed.");
  process.exitCode = 1;
});
