const TRADE_METHODS = new Set(["stake", "buy", "sell", "stake_for", "buy_for", "sell_for"]);

/**
 * Best-effort server-side verification of a confirmed trade. The transaction is
 * already final on Stellar, so a transient ledger failure never turns the
 * trade into an error in the UI; the next visit can sync it again.
 */
export async function syncTradeToServer(owner: string, txHash: string): Promise<boolean> {
  if (!owner || !/^[a-f0-9]{64}$/i.test(txHash)) return false;
  try {
    const response = await fetch("/api/portfolio", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ owner, txHash }),
      keepalive: true,
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function isTradeMethod(method: string) {
  return TRADE_METHODS.has(method);
}
