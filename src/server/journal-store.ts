import { journalPath } from "../lib/server-config.ts";
import type { MarketMetadata } from "../lib/market-metadata.ts";
import {
  Journal,
  type Cursor,
  type Market,
  type MarketData,
  type MarketProgress,
  type PublicMarket,
  type PublicWithdrawal,
  type VaultEvent,
  type Withdrawal,
  type WithdrawalData,
  type WithdrawalProgress,
} from "./journal.ts";
import { PostgresJournal } from "./postgres-journal.ts";

/**
 * Async boundary shared by the API, Actions worker, and local scripts.
 * SQLite implements it synchronously underneath; Postgres uses transactions
 * and row locks so a serverless request can never overwrite worker progress.
 */
export interface JournalStore {
  close(): Promise<void>;
  bindVault(vault: string): Promise<void>;
  bindDeployment(vault: string, resolver: string): Promise<void>;
  putTerms(termsHash: string, canonicalTerms: string): Promise<void>;
  getTerms(termsHash: string): Promise<string | undefined>;
  getTermsMany(termsHashes: string[]): Promise<Map<string, string>>;
  getCursor(): Promise<Cursor | undefined>;
  ingest(events: VaultEvent[], cursor: Cursor): Promise<void>;
  recordConfirmedMarket(data: MarketData): Promise<void>;
  listMarkets(): Promise<PublicMarket[]>;
  upsertMarketMetadata(metadata: MarketMetadata): Promise<void>;
  listMarketMetadata(): Promise<MarketMetadata[]>;
  listWithdrawals(): Promise<PublicWithdrawal[]>;
  listWithdrawalsByOwner(owner: string, limit?: number): Promise<PublicWithdrawal[]>;
  markets(): Promise<Market[]>;
  withdrawals(): Promise<Withdrawal[]>;
  updateMarket(id: string, patch: Partial<MarketProgress>): Promise<void>;
  updateWithdrawal(withdrawal: Pick<WithdrawalData, "owner" | "id">, patch: Partial<WithdrawalProgress>): Promise<void>;
  acquireLease(now: number, duration: number): Promise<string | undefined>;
  renewLease(token: string, now: number, duration: number): Promise<void>;
  releaseLease(token: string): Promise<void>;
}

export class LocalJournal implements JournalStore {
  constructor(private readonly journal: Journal) {}

  async close() { this.journal.close(); }
  async bindVault(vault: string) { this.journal.bindVault(vault); }
  async bindDeployment(vault: string, resolver: string) { this.journal.bindDeployment(vault, resolver); }
  async putTerms(termsHash: string, canonicalTerms: string) { this.journal.putTerms(termsHash, canonicalTerms); }
  async getTerms(termsHash: string) { return this.journal.getTerms(termsHash); }
  async getTermsMany(termsHashes: string[]) {
    const terms = new Map<string, string>();
    for (const hash of termsHashes) {
      const canonical = this.journal.getTerms(hash);
      if (canonical) terms.set(hash, canonical);
    }
    return terms;
  }
  async getCursor() { return this.journal.getCursor(); }
  async ingest(events: VaultEvent[], cursor: Cursor) { this.journal.ingest(events, cursor); }
  async recordConfirmedMarket(data: MarketData) { this.journal.recordConfirmedMarket(data); }
  async listMarkets() { return this.journal.listMarkets(); }
  async upsertMarketMetadata(metadata: MarketMetadata) { this.journal.upsertMarketMetadata(metadata); }
  async listMarketMetadata() { return this.journal.listMarketMetadata(); }
  async listWithdrawals() { return this.journal.listWithdrawals(); }
  async listWithdrawalsByOwner(owner: string, limit?: number) { return this.journal.listWithdrawalsByOwner(owner, limit); }
  async markets() { return this.journal.markets(); }
  async withdrawals() { return this.journal.withdrawals(); }
  async updateMarket(id: string, patch: Partial<MarketProgress>) { this.journal.updateMarket(id, patch); }
  async updateWithdrawal(withdrawal: Pick<WithdrawalData, "owner" | "id">, patch: Partial<WithdrawalProgress>) {
    this.journal.updateWithdrawal(withdrawal, patch);
  }
  async acquireLease(now: number, duration: number) { return this.journal.acquireLease(now, duration); }
  async renewLease(token: string, now: number, duration: number) { this.journal.renewLease(token, now, duration); }
  async releaseLease(token: string) { this.journal.releaseLease(token); }
}

export function isPostgresURL(value: string) {
  return /^postgres(?:ql)?:\/\//i.test(value);
}

export function asJournalStore(journal: Journal | JournalStore): JournalStore {
  return journal instanceof Journal ? new LocalJournal(journal) : journal;
}

export function openJournal(path = journalPath()): JournalStore {
  return isPostgresURL(path) ? new PostgresJournal(path) : new LocalJournal(new Journal(path));
}
