let lastRequest = 0;

/**
 * A best-effort nudge to the Actions worker. Transaction success never depends
 * on the wake call; the scheduled worker is the fallback.
 */
export async function requestWorkerWake(reason: string, options: { force?: boolean } = {}) {
  if (!options.force && Date.now() - lastRequest < 15_000) return;
  lastRequest = Date.now();
  try {
    await fetch("/api/wake", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
      keepalive: true,
    });
  } catch (error) {
    console.warn("Worker wake request failed.", error instanceof Error ? error.message : error);
  }
}
