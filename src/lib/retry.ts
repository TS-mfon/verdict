type ErrorShape = {
  code?: unknown;
  message?: unknown;
  response?: { status?: unknown };
  cause?: { code?: unknown; message?: unknown };
};

/** HTTP errors are final; connection resets and DNS hiccups are worth retrying. */
export function isTransientNetworkError(error: unknown) {
  const shape = (error ?? {}) as ErrorShape;
  if (typeof shape.response?.status === "number") return false;
  const text = [shape.code, shape.cause?.code, shape.message, shape.cause?.message]
    .filter(value => typeof value === "string")
    .join(" ");
  return /UND_ERR|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network/i.test(text);
}

export async function retryTransient<T>(operation: () => Promise<T>, attempts = 3, delayMs = 700): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isTransientNetworkError(error) || attempt === attempts - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, delayMs * (attempt + 1)));
    }
  }
  throw lastError;
}
