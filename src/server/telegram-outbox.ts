import type { JournalStore } from "./journal-store.ts";
import type { TelegramEnqueueState, TelegramOutboxItem } from "./journal.ts";
import { handleTelegramUpdate, type TelegramUpdate } from "./telegram.ts";

export const TELEGRAM_MAX_ATTEMPTS = 6;
export const TELEGRAM_LEASE_MS = 60_000;
export const TELEGRAM_BATCH_SIZE = 20;

export type TelegramProcessResult = {
  processed: boolean;
  reason: "processed" | "duplicate" | "busy" | "failed" | "unavailable";
};

export type TelegramDrainResult = { claimed: number; processed: number; failed: number };

type ProcessOptions = {
  token: string;
  origin?: string;
  fetchImpl?: typeof fetch;
};

function errorMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function retryDelay(attempts: number) {
  return Math.min(5_000 * 2 ** Math.max(0, attempts - 1), 15 * 60_000);
}

function parseUpdate(payload: string, expectedId: number): TelegramUpdate {
  const parsed: unknown = JSON.parse(payload);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Stored Telegram update is not an object");
  const update = parsed as TelegramUpdate;
  if (!Number.isSafeInteger(update.update_id) || update.update_id !== expectedId) throw new Error("Stored Telegram update id does not match its outbox row");
  return update;
}

async function processClaimed(store: JournalStore, item: TelegramOutboxItem, options: ProcessOptions) {
  try {
    const update = parseUpdate(item.payload, item.updateId);
    await handleTelegramUpdate(update, options.token, { origin: options.origin, fetchImpl: options.fetchImpl });
    await store.completeTelegramUpdate(item.updateId, item.claimToken, Date.now());
    return true;
  } catch (error) {
    const now = Date.now();
    await store.failTelegramUpdate(item.updateId, item.claimToken, errorMessage(error), now, now + retryDelay(item.attempts), TELEGRAM_MAX_ATTEMPTS)
      .catch((failure) => console.error("Could not release failed Telegram update.", errorMessage(failure)));
    console.error(`Telegram update ${item.updateId} failed.`, errorMessage(error));
    return false;
  }
}

export async function enqueueTelegramOutbox(
  store: JournalStore,
  update: TelegramUpdate,
  now = Date.now(),
): Promise<TelegramEnqueueState> {
  return store.enqueueTelegramUpdate(update.update_id, JSON.stringify(update), now);
}

export async function processQueuedTelegramUpdate(
  store: JournalStore,
  update: TelegramUpdate,
  options: ProcessOptions,
): Promise<TelegramProcessResult> {
  const item = await store.claimTelegramUpdate(update.update_id, Date.now(), TELEGRAM_LEASE_MS);
  if (!item) return { processed: false, reason: "busy" };
  const processed = await processClaimed(store, item, options);
  return { processed, reason: processed ? "processed" : "failed" };
}

export async function enqueueAndProcessTelegramUpdate(
  store: JournalStore | undefined,
  update: TelegramUpdate,
  options: ProcessOptions,
): Promise<TelegramProcessResult> {
  if (!store) return { processed: false, reason: "unavailable" };
  const state = await enqueueTelegramOutbox(store, update);
  if (state === "done") return { processed: false, reason: "duplicate" };
  if (state === "failed") return { processed: false, reason: "failed" };
  if (state === "processing") return { processed: false, reason: "busy" };
  return processQueuedTelegramUpdate(store, update, options);
}

export async function drainTelegramUpdates(
  store: JournalStore,
  options: ProcessOptions & { limit?: number },
): Promise<TelegramDrainResult> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 25), 1), 100);
  let claimed = 0;
  let processed = 0;
  let failed = 0;
  while (claimed < limit) {
    const batch = await store.claimTelegramUpdates(Math.min(TELEGRAM_BATCH_SIZE, limit - claimed), Date.now(), TELEGRAM_LEASE_MS);
    if (!batch.length) break;
    for (const item of batch) {
      claimed += 1;
      if (await processClaimed(store, item, options)) processed += 1;
      else failed += 1;
    }
    if (batch.length < TELEGRAM_BATCH_SIZE) break;
  }
  return { claimed, processed, failed };
}
