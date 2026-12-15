import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MarketMetadata } from "../lib/market-metadata.ts";

export type Outcome = "YES" | "NO" | "VOID";
export type Cursor = { ledger: number; cursor?: string };
export type SignedTransaction = {
  hash: string;
  raw: string;
  expiresAt?: number;
  nonce?: number;
  preparedAt?: number;
  replacedHashes?: string[];
  nonceWasConsumed?: boolean;
};

export type TransactionRecovery =
  | { state: "included" }
  | { state: "advanced" }
  | { state: "replacement"; transaction: SignedTransaction };

export interface MarketData {
  id: string;
  creator: string;
  kind: "Pooled" | "Amm";
  termsHash: string;
  closesAt: number;
  resolvesAt: number;
  resolveBy: number;
  sourceTxHash?: string;
}

export interface Settlement {
  outcome: Outcome;
  genlayerTx?: string;
  evidenceHash?: string;
  settlementTx?: string;
}

export interface MarketProgress extends Partial<Settlement> {
  state: "OPEN" | "AWAITING_TERMS" | "AWAITING_RESOLUTION" | "UNDETERMINED" | "AWAITING_SETTLEMENT" | "SETTLED";
  attempt?: { id: string; tx: SignedTransaction; protocolId?: string; finalization?: SignedTransaction };
  resolution?: { outcome: Outcome; genlayerTx: string; evidenceHash: string; evidence: string };
  settlement?: SignedTransaction;
  voided?: SignedTransaction;
  evidence?: string;
  retryAt?: number;
  error?: string;
}

export interface WithdrawalData {
  id: string;
  owner: string;
  amount: string;
  destinationDomain: number;
  recipient: string;
  maxFee: string;
  sourceTxHash: string;
}

export interface WithdrawalProgress {
  state: "BURNED" | "ATTESTED" | "MINT_SUBMITTED" | "MINTED";
  sourceMessage?: string;
  message?: string;
  attestation?: string;
  nonce?: string;
  destinationTxHash?: string;
  destinationFinalized?: true;
  destinationAmount?: string;
  mint?: SignedTransaction;
  mintHistory?: { hash: string; timestamp: number; state: "reverted" | "replaced" | "nonce-advanced" }[];
  scanTo?: string;
  retryAt?: number;
  error?: string;
}

export type PublicMarket = MarketData & Omit<MarketProgress, "attempt" | "resolution" | "settlement" | "voided" | "retryAt">;
export type PublicWithdrawal = WithdrawalData & Omit<WithdrawalProgress, "sourceMessage" | "message" | "attestation" | "mint" | "mintHistory" | "scanTo" | "retryAt" | "destinationFinalized">;
export type Market = MarketData & MarketProgress;
export type Withdrawal = WithdrawalData & WithdrawalProgress;
export type VaultEvent =
  | { kind: "market"; data: MarketData }
  | { kind: "settlement"; data: MarketData; settlement: Settlement }
  | { kind: "withdrawal"; data: WithdrawalData };

type Table = "markets" | "withdrawals";
type WorkRow = { data: string; progress: string };
type Deployment = { vault: string; resolver?: string };

export class JournalDeploymentMismatch extends Error {
  constructor() { super("The journal belongs to another deployment"); }
}

export function hash32(value: string): string {
  const normalized = value.replace(/^0x/i, "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) throw new Error("Expected a 32-byte hexadecimal hash");
  return normalized;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function withdrawalKey(value: Pick<WithdrawalData, "owner" | "id">): string {
  return `${value.owner}:${value.id}`;
}

function publicWithdrawal(withdrawal: Withdrawal): PublicWithdrawal {
  const { sourceMessage: _sourceMessage, message: _message, attestation: _attestation, mint: _mint,
    mintHistory: _mintHistory, scanTo: _scan, retryAt: _retryAt, destinationFinalized, ...publicRow } = withdrawal;
  if (!destinationFinalized && (publicRow.state === "MINTED" || publicRow.destinationTxHash)) {
    const { destinationTxHash: _candidateHash, ...pending } = publicRow;
    return { ...pending, state: "MINT_SUBMITTED" };
  }
  return publicRow;
}

export class Journal {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
      `);
      if (Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0) < 2) {
        this.writeTransaction(() => this.db.exec(`
          CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS terms (hash TEXT PRIMARY KEY, canonical TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS markets (id TEXT PRIMARY KEY, data TEXT NOT NULL, progress TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS withdrawals (id TEXT PRIMARY KEY, data TEXT NOT NULL, progress TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS worker_lease (id INTEGER PRIMARY KEY CHECK(id = 1), token TEXT NOT NULL, expires INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS market_metadata (
            market_id TEXT PRIMARY KEY,
            source TEXT NOT NULL,
            source_id TEXT NOT NULL,
            data TEXT NOT NULL,
            synced_at INTEGER NOT NULL,
            UNIQUE (source, source_id)
          );
          UPDATE withdrawals SET id = json_extract(data, '$.owner') || ':' || id WHERE instr(id, ':') = 0;
          CREATE INDEX IF NOT EXISTS withdrawals_owner ON withdrawals (json_extract(data, '$.owner'));
          CREATE INDEX IF NOT EXISTS market_metadata_source ON market_metadata (source, source_id);
          PRAGMA user_version = 2;
        `));
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  bindVault(vault: string): void {
    if (!vault) throw new Error("Configure the Stellar vault before opening its journal");
    const existing = this.deployment();
    if (!existing) this.db.prepare("INSERT OR IGNORE INTO metadata VALUES ('deployment', ?)").run(JSON.stringify({ vault }));
    if ((existing ?? this.deployment())?.vault !== vault) throw new JournalDeploymentMismatch();
  }

  bindDeployment(vault: string, resolver: string): void {
    this.db.prepare(`
      INSERT INTO metadata VALUES ('deployment', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
      WHERE json_extract(metadata.value, '$.vault') = ? AND json_type(metadata.value, '$.resolver') IS NULL
    `).run(JSON.stringify({ vault, resolver }), vault);
    const existing = this.deployment();
    if (existing?.vault !== vault || existing.resolver !== resolver) throw new JournalDeploymentMismatch();
  }

  putTerms(termsHash: string, canonicalTerms: string): void {
    const hash = hash32(termsHash);
    if (sha256(canonicalTerms) !== hash) throw new Error("Terms hash does not match their bytes");
    const value: unknown = JSON.parse(canonicalTerms);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Terms must be a JSON object");
    this.db.prepare("INSERT OR IGNORE INTO terms VALUES (?, ?)").run(hash, canonicalTerms);
    if (this.getTerms(hash) !== canonicalTerms) throw new Error("Stored terms differ from the submitted bytes");
  }

  getTerms(termsHash: string): string | undefined {
    const row = this.db.prepare("SELECT canonical FROM terms WHERE hash = ?").get(hash32(termsHash));
    return row?.canonical as string | undefined;
  }

  getCursor(): Cursor | undefined {
    const data = this.getMetadata("stellar_cursor");
    return data ? JSON.parse(data) as Cursor : undefined;
  }

  ingest(events: VaultEvent[], cursor: Cursor): void {
    this.writeTransaction(() => {
      const previous = this.getCursor();
      if (previous && cursor.ledger < previous.ledger) throw new Error("Stellar event cursor moved backwards");
      for (const event of events) this.ingestEvent(event);
      this.db.prepare("INSERT OR REPLACE INTO metadata VALUES ('stellar_cursor', ?)").run(JSON.stringify(cursor));
    });
  }

  recordConfirmedMarket(data: MarketData): void {
    if (!data.sourceTxHash) throw new Error("A confirmed market requires its Stellar creation transaction");
    const market = { ...data, sourceTxHash: hash32(data.sourceTxHash) };
    this.writeTransaction(() => this.ingestEvent({ kind: "market", data: market }));
  }

  listMarkets(): PublicMarket[] {
    return this.markets().map(({ attempt: _attempt, resolution: _resolution, settlement: _settlement, voided: _voided, retryAt: _retryAt, ...market }) => market);
  }

  upsertMarketMetadata(metadata: MarketMetadata): void {
    this.db.prepare(`
      INSERT INTO market_metadata (market_id, source, source_id, data, synced_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(market_id) DO UPDATE SET source = excluded.source, source_id = excluded.source_id,
        data = excluded.data, synced_at = excluded.synced_at
    `).run(metadata.marketId, metadata.source, metadata.sourceId, JSON.stringify(metadata), metadata.syncedAt);
  }

  listMarketMetadata(): MarketMetadata[] {
    const rows = this.db.prepare("SELECT data FROM market_metadata ORDER BY synced_at DESC").all() as { data: string }[];
    return rows.map(row => JSON.parse(row.data) as MarketMetadata);
  }

  listWithdrawals(): PublicWithdrawal[] {
    return this.withdrawals().map(publicWithdrawal);
  }

  listWithdrawalsByOwner(owner: string, limit = 25): PublicWithdrawal[] {
    const rows = this.db.prepare(`
      SELECT data, progress FROM withdrawals
      WHERE json_extract(data, '$.owner') = ? ORDER BY rowid DESC LIMIT ?
    `).all(owner, limit) as WorkRow[];
    return rows.map((row) => publicWithdrawal({ ...JSON.parse(row.data), ...JSON.parse(row.progress) }));
  }

  markets(): Market[] {
    return this.readRows<Market>("markets");
  }

  withdrawals(): Withdrawal[] {
    return this.readRows<Withdrawal>("withdrawals");
  }

  updateMarket(id: string, patch: Partial<MarketProgress>): void {
    this.updateProgress("markets", id, patch);
  }

  updateWithdrawal(withdrawal: Pick<WithdrawalData, "owner" | "id">, patch: Partial<WithdrawalProgress>): void {
    this.updateProgress("withdrawals", withdrawalKey(withdrawal), patch);
  }

  acquireLease(now: number, duration: number): string | undefined {
    const token = randomUUID();
    const result = this.db.prepare(`
      INSERT INTO worker_lease VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET token = excluded.token, expires = excluded.expires
      WHERE worker_lease.expires <= ?
    `).run(token, now + duration, now);
    return result.changes === 1 ? token : undefined;
  }

  renewLease(token: string, now: number, duration: number): void {
    const result = this.db.prepare("UPDATE worker_lease SET expires = ? WHERE token = ? AND expires > ?")
      .run(now + duration, token, now);
    if (result.changes !== 1) throw new Error("Worker lease expired");
  }

  releaseLease(token: string): void {
    this.db.prepare("DELETE FROM worker_lease WHERE token = ?").run(token);
  }

  private writeTransaction(write: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private ingestEvent(event: VaultEvent): void {
    if (event.kind === "withdrawal") {
      this.insert("withdrawals", withdrawalKey(event.data), event.data, { state: "BURNED" });
      return;
    }
    this.insert("markets", event.data.id, event.data, { state: "OPEN" });
    if (event.kind === "settlement") {
      const current = JSON.parse(this.getRow("markets", event.data.id)!.progress) as MarketProgress;
      if (current.state === "SETTLED" && (current.outcome !== event.settlement.outcome || current.genlayerTx !== event.settlement.genlayerTx
        || current.evidenceHash !== event.settlement.evidenceHash || (current.settlementTx && current.settlementTx !== event.settlement.settlementTx))) {
        throw new Error(`Conflicting Stellar settlement for market ${event.data.id}`);
      }
      const candidate = current.resolution;
      const evidence = candidate && candidate.evidenceHash === event.settlement.evidenceHash && candidate.genlayerTx === event.settlement.genlayerTx
        && candidate.outcome === event.settlement.outcome ? candidate.evidence : current.evidence;
      this.updateMarket(event.data.id, {
        ...event.settlement, genlayerTx: event.settlement.genlayerTx, evidenceHash: event.settlement.evidenceHash,
        state: "SETTLED", evidence, attempt: undefined, resolution: undefined, settlement: undefined, voided: undefined,
        retryAt: undefined, error: undefined,
      });
    }
  }

  private insert(table: Table, id: string, data: MarketData | WithdrawalData, progress: MarketProgress | WithdrawalProgress): void {
    const row = this.getRow(table, id);
    if (!row) {
      this.db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?)`).run(id, JSON.stringify(data), JSON.stringify(progress));
      return;
    }
    const existing = JSON.parse(row.data) as Record<string, unknown>;
    const conflict = Object.entries(data).some(([key, value]) => value !== undefined && existing[key] !== undefined && existing[key] !== value);
    if (conflict) throw new Error(`Conflicting vault event for ${table} ${id}`);
    if (!existing.sourceTxHash && data.sourceTxHash) {
      this.db.prepare(`UPDATE ${table} SET data = ? WHERE id = ?`).run(JSON.stringify({ ...existing, sourceTxHash: data.sourceTxHash }), id);
    }
  }

  private getMetadata(key: string): string | undefined {
    return this.db.prepare("SELECT value FROM metadata WHERE key = ?").get(key)?.value as string | undefined;
  }

  private deployment(): Deployment | undefined {
    const stored = this.getMetadata("deployment");
    return stored ? JSON.parse(stored) as Deployment : undefined;
  }

  private getRow(table: Table, id: string): WorkRow | undefined {
    return this.db.prepare(`SELECT data, progress FROM ${table} WHERE id = ?`).get(id) as WorkRow | undefined;
  }

  private readRows<T>(table: Table): T[] {
    const rows = this.db.prepare(`SELECT data, progress FROM ${table} ORDER BY rowid`).all() as WorkRow[];
    return rows.map((row) => ({ ...JSON.parse(row.data), ...JSON.parse(row.progress) }) as T);
  }

  private updateProgress(table: Table, id: string, patch: Partial<MarketProgress | WithdrawalProgress>): void {
    const row = this.getRow(table, id);
    if (!row) throw new Error(`Unknown ${table} ${id}`);
    const next = JSON.parse(row.progress) as Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    const progress = JSON.stringify(next);
    const result = this.db.prepare(`UPDATE ${table} SET progress = ? WHERE id = ? AND progress = ?`).run(progress, id, row.progress);
    if (result.changes !== 1) throw new Error(`Concurrent update for ${table} ${id}`);
  }
}
