import { journalPath } from "../lib/server-config.ts";
import type { MarketMetadata } from "../lib/market-metadata.ts";
import type { PortfolioTrade } from "../lib/portfolio.ts";
import {
  Journal,
  type Cursor,
  type EmailAccount,
  type EmailSessionRecord,
  type Market,
  type MarketData,
  type MarketPricePoint,
  type MarketProgress,
  type ProfilePatch,
  type PublicMarket,
  type PublicWithdrawal,
  type TelegramEnqueueState,
  type TelegramIntent,
  type TelegramOutboxItem,
  type UserProfile,
  type VaultEvent,
  type VaultMigrationSummary,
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
  migrateVault(vault: string): Promise<VaultMigrationSummary>;
  putTerms(termsHash: string, canonicalTerms: string): Promise<void>;
  getTerms(termsHash: string): Promise<string | undefined>;
  getTermsMany(termsHashes: string[]): Promise<Map<string, string>>;
  getCursor(): Promise<Cursor | undefined>;
  ingest(events: VaultEvent[], cursor: Cursor): Promise<void>;
  recordConfirmedMarket(data: MarketData): Promise<void>;
  listMarkets(): Promise<PublicMarket[]>;
  upsertMarketMetadata(metadata: MarketMetadata): Promise<void>;
  listMarketMetadata(): Promise<MarketMetadata[]>;
  recordMarketPrice(point: MarketPricePoint): Promise<void>;
  listMarketPrices(marketId: string, since?: number, limit?: number): Promise<MarketPricePoint[]>;
  getProfile(owner: string): Promise<UserProfile | undefined>;
  findProfileByUsername(username: string): Promise<UserProfile | undefined>;
  saveProfile(owner: string, patch: ProfilePatch): Promise<UserProfile>;
  createTelegramLink(owner: string, code: string, expires: number): Promise<void>;
  consumeTelegramLink(code: string, chatId: string, username: string | undefined, now?: number): Promise<string | undefined>;
  clearTelegramLink(owner: string): Promise<void>;
  getProfileByTelegram(chatId: string): Promise<UserProfile | undefined>;
  saveEmailAccount(input: { email: string; authUserId: string; name?: string }): Promise<void>;
  getEmailAccount(email: string): Promise<EmailAccount | undefined>;
  bindEmailOwner(email: string, owner: string, accountId: string): Promise<EmailAccount>;
  createEmailSession(tokenHash: string, email: string, expiresAt: number): Promise<void>;
  getEmailSession(tokenHash: string, now?: number): Promise<EmailSessionRecord | undefined>;
  deleteEmailSession(tokenHash: string): Promise<void>;
  enqueueTelegramUpdate(updateId: number, payload: string, now?: number): Promise<TelegramEnqueueState>;
  claimTelegramUpdate(updateId: number, now?: number, leaseMs?: number): Promise<TelegramOutboxItem | undefined>;
  claimTelegramUpdates(limit: number, now?: number, leaseMs?: number): Promise<TelegramOutboxItem[]>;
  completeTelegramUpdate(updateId: number, claimToken: string, now?: number): Promise<void>;
  failTelegramUpdate(updateId: number, claimToken: string, error: string, now: number, retryAt: number, maxAttempts: number): Promise<void>;
  createTelegramIntent(intent: TelegramIntent): Promise<boolean>;
  getTelegramIntent(id: string): Promise<TelegramIntent | undefined>;
  finishTelegramIntent(id: string, patch: Pick<TelegramIntent, "status" | "updatedAt"> & Partial<Pick<TelegramIntent, "txHash" | "shares" | "error">>): Promise<void>;
  recordPortfolioTrade(trade: PortfolioTrade): Promise<boolean>;
  listPortfolioTrades(owner: string, limit?: number): Promise<PortfolioTrade[]>;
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
  async migrateVault(vault: string) { return this.journal.migrateVault(vault); }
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
  async recordMarketPrice(point: MarketPricePoint) { this.journal.recordMarketPrice(point); }
  async listMarketPrices(marketId: string, since = 0, limit = 1_000) { return this.journal.listMarketPrices(marketId, since, limit); }
  async getProfile(owner: string) { return this.journal.getProfile(owner); }
  async findProfileByUsername(username: string) { return this.journal.findProfileByUsername(username); }
  async saveProfile(owner: string, patch: ProfilePatch) { return this.journal.saveProfile(owner, patch); }
  async createTelegramLink(owner: string, code: string, expires: number) { this.journal.createTelegramLink(owner, code, expires); }
  async consumeTelegramLink(code: string, chatId: string, username: string | undefined, now = Math.floor(Date.now() / 1_000)) {
    return this.journal.consumeTelegramLink(code, chatId, username, now);
  }
  async clearTelegramLink(owner: string) { this.journal.clearTelegramLink(owner); }
  async getProfileByTelegram(chatId: string) { return this.journal.getProfileByTelegram(chatId); }
  async saveEmailAccount(input: { email: string; authUserId: string; name?: string }) { this.journal.saveEmailAccount(input); }
  async getEmailAccount(email: string) { return this.journal.getEmailAccount(email); }
  async bindEmailOwner(email: string, owner: string, accountId: string) { return this.journal.bindEmailOwner(email, owner, accountId); }
  async createEmailSession(tokenHash: string, email: string, expiresAt: number) {
    this.journal.createEmailSession(tokenHash, email, expiresAt);
  }
  async getEmailSession(tokenHash: string, now = Math.floor(Date.now() / 1_000)) {
    return this.journal.getEmailSession(tokenHash, now);
  }
  async deleteEmailSession(tokenHash: string) { this.journal.deleteEmailSession(tokenHash); }
  async enqueueTelegramUpdate(updateId: number, payload: string, now?: number) {
    return this.journal.enqueueTelegramUpdate(updateId, payload, now);
  }
  async claimTelegramUpdate(updateId: number, now?: number, leaseMs?: number) {
    return this.journal.claimTelegramUpdate(updateId, now, leaseMs);
  }
  async claimTelegramUpdates(limit: number, now?: number, leaseMs?: number) {
    return this.journal.claimTelegramUpdates(limit, now, leaseMs);
  }
  async completeTelegramUpdate(updateId: number, claimToken: string, now?: number) {
    this.journal.completeTelegramUpdate(updateId, claimToken, now);
  }
  async failTelegramUpdate(updateId: number, claimToken: string, error: string, now: number, retryAt: number, maxAttempts: number) {
    this.journal.failTelegramUpdate(updateId, claimToken, error, now, retryAt, maxAttempts);
  }
  async createTelegramIntent(intent: TelegramIntent) { return this.journal.createTelegramIntent(intent); }
  async getTelegramIntent(id: string) { return this.journal.getTelegramIntent(id); }
  async finishTelegramIntent(id: string, patch: Pick<TelegramIntent, "status" | "updatedAt"> & Partial<Pick<TelegramIntent, "txHash" | "shares" | "error">>) {
    this.journal.finishTelegramIntent(id, patch);
  }
  async recordPortfolioTrade(trade: PortfolioTrade) { return this.journal.recordPortfolioTrade(trade); }
  async listPortfolioTrades(owner: string, limit?: number) { return this.journal.listPortfolioTrades(owner, limit); }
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
