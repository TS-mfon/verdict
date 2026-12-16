export type WakeDispatch = {
  repository: string;
  token: string;
  reason: string;
  fetchImpl?: typeof fetch;
};

export type TermsDispatch = {
  repository: string;
  token: string;
  termsHash: string;
  terms: string;
  fetchImpl?: typeof fetch;
};

export type MarketSyncDispatch = {
  repository: string;
  token: string;
  limit?: number;
  force?: boolean;
  fetchImpl?: typeof fetch;
};

export type TelegramWakeDispatch = {
  repository: string;
  token: string;
  updateId?: number;
  fetchImpl?: typeof fetch;
};

export type WakeResult = { dispatched: true; status: number } | { dispatched: false; reason: string };

function repository(value: string) {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value.trim());
  return match ? match[0] : "";
}

async function dispatch(repositoryName: string, token: string, eventType: string, clientPayload: Record<string, unknown>, fetchImpl: typeof fetch): Promise<WakeResult> {
  const target = repository(repositoryName);
  if (!target || !token.trim()) return { dispatched: false, reason: "not-configured" };
  const api = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const response = await fetchImpl(`${api}/repos/${target}/dispatches`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({
      event_type: eventType,
      client_payload: { ...clientPayload, requestedAt: new Date().toISOString() },
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return { dispatched: false, reason: `github-${response.status}` };
  }
  return { dispatched: true, status: response.status };
}

export async function dispatchWorkerWake({ repository: repo, token, reason, fetchImpl = fetch }: WakeDispatch): Promise<WakeResult> {
  return dispatch(repo, token, "worker-wake", { reason: reason.slice(0, 120) }, fetchImpl);
}

export async function dispatchWorkerTerms({ repository: repo, token, termsHash, terms, fetchImpl = fetch }: TermsDispatch): Promise<WakeResult> {
  if (!/^[a-f0-9]{64}$/.test(termsHash) || Buffer.byteLength(terms, "utf8") > 16_384) {
    return { dispatched: false, reason: "invalid-terms" };
  }
  return dispatch(repo, token, "market-terms", { termsHash, terms }, fetchImpl);
}

export async function dispatchMarketSync({ repository: repo, token, limit, force, fetchImpl = fetch }: MarketSyncDispatch): Promise<WakeResult> {
  const bounded = typeof limit === "number" && Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 40) : undefined;
  return dispatch(repo, token, "market-sync", { ...(bounded ? { limit: bounded } : {}), ...(force ? { force: true } : {}) }, fetchImpl);
}

export async function dispatchTelegramWake({ repository: repo, token, updateId, fetchImpl = fetch }: TelegramWakeDispatch): Promise<WakeResult> {
  const bounded = typeof updateId === "number" && Number.isSafeInteger(updateId) && updateId >= 0 ? updateId : undefined;
  return dispatch(repo, token, "telegram-wake", {
    reason: "telegram-message",
    ...(bounded === undefined ? {} : { updateId: bounded }),
  }, fetchImpl);
}
