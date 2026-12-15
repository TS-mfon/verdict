import { journalPath } from "../lib/server-config.ts";
import { openJournal, type JournalStore } from "./journal-store.ts";

type Registry = { path?: string; journal?: JournalStore; bound: Set<string> };

function registry() {
  const scope = globalThis as typeof globalThis & { __verdictJournal?: Registry };
  scope.__verdictJournal ??= { bound: new Set() };
  return scope.__verdictJournal;
}

/**
 * Server runtimes reuse one pool across requests. Opening a new Postgres pool
 * per request paid a TLS handshake and schema check every time.
 */
export function sharedJournal(path = journalPath()) {
  const state = registry();
  if (!state.journal || state.path !== path) {
    state.journal = openJournal(path);
    state.path = path;
    state.bound = new Set();
  }
  return state.journal;
}

/** Verify the deployment once per process, not on every read. */
export async function bindSharedVault(journal: JournalStore, vault: string) {
  const state = registry();
  if (state.bound.has(vault)) return;
  await journal.bindVault(vault);
  state.bound.add(vault);
}

export function forgetSharedJournal() {
  const scope = globalThis as typeof globalThis & { __verdictJournal?: Registry };
  delete scope.__verdictJournal;
}
