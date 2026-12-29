import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MarketMetadata } from "../lib/market-metadata.ts";
import type { PortfolioSource, PortfolioTrade } from "../lib/portfolio.ts";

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
  pendingChecks?: number;
  revertChecks?: number;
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

export type PublicMarket = MarketData & Omit<MarketProgress, "attempt" | "resolution" | "settlement" | "voided" | "retryAt" | "pendingChecks" | "revertChecks">;
export type PublicWithdrawal = WithdrawalData & Omit<WithdrawalProgress, "sourceMessage" | "message" | "attestation" | "mint" | "mintHistory" | "scanTo" | "retryAt" | "destinationFinalized">;
export type Market = MarketData & MarketProgress;
export type Withdrawal = WithdrawalData & WithdrawalProgress;
export type MarketPricePoint = {
  marketId: string;
  observedAt: number;
  yes?: number;
  no?: number;
  volume?: number;
  liquidity?: number;
  source: "polymarket" | "chain";
};
export type UserProfile = {
  owner: string;
  username?: string;
  displayName?: string;
  bio?: string;
  avatar?: string;
  telegramChatId?: string;
  telegramUsername?: string;
  createdAt: number;
  updatedAt: number;
};
export type ProfilePatch = {
  username?: string | null;
  displayName?: string | null;
  bio?: string | null;
  avatar?: string | null;
};
export type EmailAccount = {
  email: string;
  authUserId: string;
  name?: string;
  owner?: string;
  accountId?: string;
  createdAt: number;
  updatedAt: number;
};
export type EmailAccountRecord = Omit<EmailAccount, "createdAt" | "updatedAt">;
export type EmailSessionRecord = EmailAccountRecord & { expiresAt: number };

export class EmailOwnerTakenError extends Error {
  constructor() {
    super("That Stellar account is already linked to another email.");
  }
}
export type VaultEvent =
  | { kind: "market"; data: MarketData }
  | { kind: "settlement"; data: MarketData; settlement: Settlement }
  | { kind: "withdrawal"; data: WithdrawalData };

export type TelegramEnqueueState = "queued" | "processing" | "done" | "failed";
export type TelegramOutboxItem = {
  updateId: number;
  payload: string;
  attempts: number;
  claimToken: string;
  availableAt: number;
  receivedAt: number;
};
export type TelegramIntentStatus = "pending" | "processing" | "done" | "failed";
export type TelegramIntent = {
  id: string;
  chatId: string;
  owner: string;
  marketId: string;
  side: "Yes" | "No";
  amount: string;
  status: TelegramIntentStatus;
  txHash?: string;
  shares?: string;
  error?: string;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
};

type Table = "markets" | "withdrawals";
type WorkRow = { data: string; progress: string };
type Deployment = { vault: string; resolver?: string };
type TelegramOutboxRow = {
  update_id: number;
  payload: string;
  status: TelegramEnqueueState | "pending";
  attempts: number;
  available_at: number;
  lease_until: number;
  received_at: number;
  claim_token?: string | null;
};

export class JournalDeploymentMismatch extends Error {
  constructor() { super("The journal belongs to another deployment"); }
}

export type VaultMigrationSummary = {
  previousVault: string | null;
  vault: string;
  changed: boolean;
  cleared: {
    markets: number;
    withdrawals: number;
    marketMetadata: number;
    marketPriceHistory: number;
    telegramIntents: number;
  };
  preserved: {
    profiles: number;
    telegramLinks: number;
    telegramUpdates: number;
  };
};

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
      const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
      if (version < 3) {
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
          CREATE TABLE IF NOT EXISTS market_price_history (
            market_id TEXT NOT NULL,
            observed_at INTEGER NOT NULL,
            yes_price REAL,
            no_price REAL,
            volume REAL,
            liquidity REAL,
            source TEXT NOT NULL,
            PRIMARY KEY (market_id, observed_at, source)
          );
          CREATE INDEX IF NOT EXISTS market_price_history_market ON market_price_history (market_id, observed_at);
          CREATE TABLE IF NOT EXISTS profiles (
            owner TEXT PRIMARY KEY,
            username TEXT UNIQUE,
            display_name TEXT,
            bio TEXT,
            avatar TEXT,
            telegram_chat_id TEXT,
            telegram_username TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS profiles_telegram ON profiles (telegram_chat_id);
          CREATE TABLE IF NOT EXISTS telegram_links (
            code TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS telegram_links_owner ON telegram_links (owner);
          PRAGMA user_version = 3;
        `));
      }
      if (version < 4) {
        this.writeTransaction(() => this.db.exec(`
          CREATE TABLE IF NOT EXISTS telegram_updates (
            update_id INTEGER PRIMARY KEY,
            payload TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed')),
            attempts INTEGER NOT NULL DEFAULT 0,
            available_at INTEGER NOT NULL,
            lease_until INTEGER NOT NULL DEFAULT 0,
            claim_token TEXT,
            received_at INTEGER NOT NULL,
            completed_at INTEGER,
            last_error TEXT
          );
          CREATE INDEX IF NOT EXISTS telegram_updates_due ON telegram_updates (status, available_at);
          PRAGMA user_version = 4;
        `));
      }
      if (version < 5) {
        this.writeTransaction(() => this.db.exec(`
          CREATE TABLE IF NOT EXISTS telegram_intents (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            owner TEXT NOT NULL,
            market_id TEXT NOT NULL,
            side TEXT NOT NULL,
            amount TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed')),
            tx_hash TEXT,
            shares TEXT,
            error TEXT,
            expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS telegram_intents_owner ON telegram_intents (owner, created_at);
          PRAGMA user_version = 5;
        `));
      }
      if (version < 6) {
        this.writeTransaction(() => this.db.exec(`
          CREATE TABLE IF NOT EXISTS portfolio_trades (
            vault TEXT NOT NULL,
            tx_hash TEXT NOT NULL,
            owner TEXT NOT NULL,
            market_id TEXT NOT NULL,
            side TEXT NOT NULL CHECK (side IN ('Yes', 'No')),
            action TEXT NOT NULL CHECK (action IN ('Buy', 'Sell')),
            usdc TEXT NOT NULL,
            shares TEXT NOT NULL,
            ledger INTEGER,
            observed_at INTEGER NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('wallet', 'passkey', 'telegram')),
            created_at INTEGER NOT NULL,
            PRIMARY KEY (vault, tx_hash)
          );
          CREATE INDEX IF NOT EXISTS portfolio_trades_owner
            ON portfolio_trades (vault, owner, observed_at);
          PRAGMA user_version = 6;
        `));
      }
      if (version < 7) {
        this.writeTransaction(() => this.db.exec(`
          CREATE TABLE IF NOT EXISTS email_accounts (
            email TEXT PRIMARY KEY,
            auth_user_id TEXT NOT NULL,
            name TEXT,
            owner TEXT UNIQUE,
            account_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS email_sessions (
            token_hash TEXT PRIMARY KEY,
            email TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS email_sessions_email ON email_sessions (email);
          CREATE INDEX IF NOT EXISTS email_sessions_expiry ON email_sessions (expires_at);
          PRAGMA user_version = 7;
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

  migrateVault(vault: string): VaultMigrationSummary {
    if (!vault) throw new Error("Configure the Stellar vault before migrating its journal");
    const existing = this.deployment();
    const count = (table: string) => Number((this.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
    const preserved = {
      profiles: count("profiles"),
      telegramLinks: count("telegram_links"),
      telegramUpdates: count("telegram_updates"),
    };
    if (existing?.vault === vault) {
      return {
        previousVault: existing.vault,
        vault,
        changed: false,
        cleared: { markets: 0, withdrawals: 0, marketMetadata: 0, marketPriceHistory: 0, telegramIntents: 0 },
        preserved,
      };
    }
    let summary: VaultMigrationSummary | undefined;
    this.writeTransaction(() => {
      summary = {
        previousVault: existing?.vault ?? null,
        vault,
        changed: true,
        cleared: {
          markets: count("markets"),
          withdrawals: count("withdrawals"),
          marketMetadata: count("market_metadata"),
          marketPriceHistory: count("market_price_history"),
          telegramIntents: count("telegram_intents"),
        },
        preserved,
      };
      this.db.exec(`
        DELETE FROM markets;
        DELETE FROM withdrawals;
        DELETE FROM market_metadata;
        DELETE FROM market_price_history;
        DELETE FROM telegram_intents;
        DELETE FROM metadata WHERE key IN ('deployment', 'stellar_cursor');
      `);
      this.db.prepare("INSERT INTO metadata (key, value) VALUES ('deployment', ?)")
        .run(JSON.stringify({ vault }));
    });
    return summary!;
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
    return this.markets().map(({ attempt: _attempt, resolution: _resolution, settlement: _settlement, voided: _voided, retryAt: _retryAt, pendingChecks: _pendingChecks, revertChecks: _revertChecks, ...market }) => market);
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

  recordMarketPrice(point: MarketPricePoint): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO market_price_history
        (market_id, observed_at, yes_price, no_price, volume, liquidity, source)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(point.marketId, point.observedAt, point.yes ?? null, point.no ?? null,
      point.volume ?? null, point.liquidity ?? null, point.source);
  }

  listMarketPrices(marketId: string, since = 0, limit = 1_000): MarketPricePoint[] {
    const rows = this.db.prepare(`
      SELECT market_id AS marketId, observed_at AS observedAt, yes_price AS yes, no_price AS no,
        volume, liquidity, source
      FROM market_price_history WHERE market_id = ? AND observed_at >= ?
      ORDER BY observed_at ASC LIMIT ?
    `).all(marketId, since, Math.min(Math.max(limit, 1), 5_000)) as MarketPricePoint[];
    return rows;
  }

  private profileRow(where: string, value: string): UserProfile | undefined {
    const row = this.db.prepare(`
      SELECT owner, username, display_name AS displayName, bio, avatar,
        telegram_chat_id AS telegramChatId, telegram_username AS telegramUsername,
        created_at AS createdAt, updated_at AS updatedAt
      FROM profiles WHERE ${where} = ?
    `).get(value) as UserProfile | undefined;
    return row;
  }

  getProfile(owner: string): UserProfile | undefined {
    return this.profileRow("owner", owner);
  }

  findProfileByUsername(username: string): UserProfile | undefined {
    return this.profileRow("username", username);
  }

  saveProfile(owner: string, patch: ProfilePatch): UserProfile {
    const now = Math.floor(Date.now() / 1_000);
    const existing = this.getProfile(owner);
    const next = {
      owner,
      username: patch.username === undefined ? existing?.username : patch.username ?? null,
      displayName: patch.displayName === undefined ? existing?.displayName : patch.displayName ?? null,
      bio: patch.bio === undefined ? existing?.bio : patch.bio ?? null,
      avatar: patch.avatar === undefined ? existing?.avatar : patch.avatar ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.db.prepare(`
      INSERT INTO profiles (owner, username, display_name, bio, avatar, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET username = excluded.username, display_name = excluded.display_name,
        bio = excluded.bio, avatar = excluded.avatar, updated_at = excluded.updated_at
    `).run(owner, next.username ?? null, next.displayName ?? null, next.bio ?? null,
      next.avatar ?? null, next.createdAt, next.updatedAt);
    return this.getProfile(owner)!;
  }

  createTelegramLink(owner: string, code: string, expires: number): void {
    const now = Math.floor(Date.now() / 1_000);
    this.writeTransaction(() => {
      this.saveProfile(owner, {});
      this.db.prepare("DELETE FROM telegram_links WHERE owner = ? OR expires_at <= ?").run(owner, now);
      this.db.prepare("INSERT INTO telegram_links (code, owner, expires_at, created_at) VALUES (?, ?, ?, ?)")
        .run(code, owner, expires, now);
    });
  }

  consumeTelegramLink(code: string, chatId: string, username: string | undefined, now = Math.floor(Date.now() / 1_000)): string | undefined {
    const row = this.db.prepare("SELECT owner FROM telegram_links WHERE code = ? AND expires_at > ?")
      .get(code, now) as { owner: string } | undefined;
    if (!row) return undefined;
    this.writeTransaction(() => {
      this.db.prepare("UPDATE profiles SET telegram_chat_id = NULL, telegram_username = NULL WHERE telegram_chat_id = ?")
        .run(chatId);
      this.db.prepare("UPDATE profiles SET telegram_chat_id = ?, telegram_username = ?, updated_at = ? WHERE owner = ?")
        .run(chatId, username ?? null, now, row.owner);
      this.db.prepare("DELETE FROM telegram_links WHERE code = ?").run(code);
    });
    return row.owner;
  }

  clearTelegramLink(owner: string): void {
    this.db.prepare("UPDATE profiles SET telegram_chat_id = NULL, telegram_username = NULL, updated_at = ? WHERE owner = ?")
      .run(Math.floor(Date.now() / 1_000), owner);
  }

  getProfileByTelegram(chatId: string): UserProfile | undefined {
    return this.profileRow("telegram_chat_id", chatId);
  }

  saveEmailAccount(input: { email: string; authUserId: string; name?: string }): void {
    const now = Math.floor(Date.now() / 1_000);
    this.db.prepare(`
      INSERT INTO email_accounts (email, auth_user_id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(email) DO UPDATE SET auth_user_id = excluded.auth_user_id,
        name = COALESCE(excluded.name, email_accounts.name), updated_at = excluded.updated_at
    `).run(input.email, input.authUserId, input.name ?? null, now, now);
  }

  getEmailAccount(email: string): EmailAccount | undefined {
    return this.db.prepare(`
      SELECT email, auth_user_id AS authUserId, name, owner, account_id AS accountId,
        created_at AS createdAt, updated_at AS updatedAt
      FROM email_accounts WHERE email = ?
    `).get(email) as EmailAccount | undefined;
  }

  bindEmailOwner(email: string, owner: string, accountId: string): EmailAccount {
    const now = Math.floor(Date.now() / 1_000);
    this.writeTransaction(() => {
      const account = this.getEmailAccount(email);
      if (!account) throw new Error("Email account not found.");
      const taken = this.db.prepare("SELECT email FROM email_accounts WHERE owner = ? AND email <> ?")
        .get(owner, email) as { email: string } | undefined;
      if (taken) throw new EmailOwnerTakenError();
      this.db.prepare("UPDATE email_accounts SET owner = ?, account_id = ?, updated_at = ? WHERE email = ?")
        .run(owner, accountId, now, email);
    });
    return this.getEmailAccount(email)!;
  }

  createEmailSession(tokenHash: string, email: string, expiresAt: number): void {
    const now = Math.floor(Date.now() / 1_000);
    this.writeTransaction(() => {
      this.db.prepare("DELETE FROM email_sessions WHERE expires_at <= ?").run(now);
      this.db.prepare("INSERT INTO email_sessions (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)")
        .run(tokenHash, email, expiresAt, now);
    });
  }

  getEmailSession(tokenHash: string, now = Math.floor(Date.now() / 1_000)): EmailSessionRecord | undefined {
    return this.db.prepare(`
      SELECT a.email, a.auth_user_id AS authUserId, a.name, a.owner, a.account_id AS accountId,
        s.expires_at AS expiresAt
      FROM email_sessions s JOIN email_accounts a ON a.email = s.email
      WHERE s.token_hash = ? AND s.expires_at > ?
    `).get(tokenHash, now) as EmailSessionRecord | undefined;
  }

  deleteEmailSession(tokenHash: string): void {
    this.db.prepare("DELETE FROM email_sessions WHERE token_hash = ?").run(tokenHash);
  }

  enqueueTelegramUpdate(updateId: number, payload: string, now = Date.now()): TelegramEnqueueState {
    if (!Number.isSafeInteger(updateId) || updateId < 0) throw new Error("A Telegram update needs a safe numeric id");
    this.db.prepare(`
      INSERT OR IGNORE INTO telegram_updates
        (update_id, payload, status, attempts, available_at, lease_until, received_at)
      VALUES (?, ?, 'pending', 0, ?, 0, ?)
    `).run(updateId, payload, now, now);
    const row = this.db.prepare("SELECT status, lease_until AS leaseUntil FROM telegram_updates WHERE update_id = ?")
      .get(updateId) as { status: TelegramEnqueueState | "pending"; leaseUntil: number };
    if (row.status === "done") return "done";
    if (row.status === "failed") return "failed";
    if (row.status === "processing" && row.leaseUntil > now) return "processing";
    return "queued";
  }

  claimTelegramUpdate(updateId: number, now = Date.now(), leaseMs = 60_000): TelegramOutboxItem | undefined {
    let item: TelegramOutboxItem | undefined;
    this.writeTransaction(() => {
      const row = this.db.prepare(`
        SELECT update_id, payload, status, attempts, available_at, lease_until, received_at, claim_token
        FROM telegram_updates WHERE update_id = ?
      `).get(updateId) as TelegramOutboxRow | undefined;
      if (!row || row.status === "done" || row.status === "failed") return;
      if (row.status === "processing" && row.lease_until > now) return;
      const claimToken = randomUUID();
      this.db.prepare(`
        UPDATE telegram_updates
        SET status = 'processing', attempts = attempts + 1, claim_token = ?, lease_until = ?
        WHERE update_id = ?
      `).run(claimToken, now + leaseMs, updateId);
      item = {
        updateId: Number(row.update_id),
        payload: row.payload,
        attempts: row.attempts + 1,
        claimToken,
        availableAt: row.available_at,
        receivedAt: row.received_at,
      };
    });
    return item;
  }

  claimTelegramUpdates(limit: number, now = Date.now(), leaseMs = 60_000): TelegramOutboxItem[] {
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), 50);
    const items: TelegramOutboxItem[] = [];
    this.writeTransaction(() => {
      const rows = this.db.prepare(`
        SELECT update_id, payload, status, attempts, available_at, lease_until, received_at, claim_token
        FROM telegram_updates
        WHERE (status = 'pending' AND available_at <= ?) OR (status = 'processing' AND lease_until <= ?)
        ORDER BY received_at ASC, update_id ASC LIMIT ?
      `).all(now, now, bounded) as TelegramOutboxRow[];
      for (const row of rows) {
        const claimToken = randomUUID();
        this.db.prepare(`
          UPDATE telegram_updates
          SET status = 'processing', attempts = attempts + 1, claim_token = ?, lease_until = ?
          WHERE update_id = ?
        `).run(claimToken, now + leaseMs, row.update_id);
        items.push({
          updateId: Number(row.update_id),
          payload: row.payload,
          attempts: row.attempts + 1,
          claimToken,
          availableAt: row.available_at,
          receivedAt: row.received_at,
        });
      }
    });
    return items;
  }

  completeTelegramUpdate(updateId: number, claimToken: string, now = Date.now()): void {
    const result = this.db.prepare(`
      UPDATE telegram_updates
      SET status = 'done', completed_at = ?, claim_token = NULL, lease_until = 0, last_error = NULL
      WHERE update_id = ? AND claim_token = ? AND status = 'processing'
    `).run(now, updateId, claimToken);
    if (result.changes !== 1) throw new Error("Telegram update claim was lost before completion");
  }

  failTelegramUpdate(updateId: number, claimToken: string, error: string, now: number, retryAt: number, maxAttempts: number): void {
    this.db.prepare(`
      UPDATE telegram_updates
      SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
        available_at = ?, claim_token = NULL, lease_until = 0, last_error = ?
      WHERE update_id = ? AND claim_token = ? AND status = 'processing'
    `).run(Math.max(1, maxAttempts), retryAt, error.slice(0, 500), updateId, claimToken);
  }

  createTelegramIntent(intent: TelegramIntent): boolean {
    const result = this.db.prepare(`
      INSERT INTO telegram_intents
        (id, chat_id, owner, market_id, side, amount, status, tx_hash, shares, error, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(intent.id, intent.chatId, intent.owner, intent.marketId, intent.side, intent.amount, intent.status,
      intent.txHash ?? null, intent.shares ?? null, intent.error ?? null, intent.expiresAt, intent.createdAt, intent.updatedAt);
    return result.changes === 1;
  }

  getTelegramIntent(id: string): TelegramIntent | undefined {
    const row = this.db.prepare(`
      SELECT id, chat_id AS chatId, owner, market_id AS marketId, side, amount, status,
        tx_hash AS txHash, shares, error, expires_at AS expiresAt, created_at AS createdAt, updated_at AS updatedAt
      FROM telegram_intents WHERE id = ?
    `).get(id) as TelegramIntent | undefined;
    return row;
  }

  finishTelegramIntent(id: string, patch: Pick<TelegramIntent, "status" | "updatedAt"> & Partial<Pick<TelegramIntent, "txHash" | "shares" | "error">>): void {
    this.db.prepare(`
      UPDATE telegram_intents SET status = ?, tx_hash = COALESCE(?, tx_hash), shares = COALESCE(?, shares),
        error = ?, updated_at = ? WHERE id = ?
    `).run(patch.status, patch.txHash ?? null, patch.shares ?? null, patch.error?.slice(0, 500) ?? null, patch.updatedAt, id);
  }

  recordPortfolioTrade(trade: PortfolioTrade): boolean {
    const deployment = this.deployment();
    if (!deployment) throw new JournalDeploymentMismatch();
    if (deployment.vault !== trade.vault) throw new JournalDeploymentMismatch();
    const result = this.db.prepare(`
      INSERT INTO portfolio_trades
        (vault, tx_hash, owner, market_id, side, action, usdc, shares, ledger, observed_at, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(vault, tx_hash) DO NOTHING
    `).run(trade.vault, trade.txHash, trade.owner, trade.marketId, trade.side, trade.action,
      trade.usdc, trade.shares, trade.ledger ?? null, trade.observedAt, trade.source, Math.floor(Date.now() / 1_000));
    return result.changes === 1;
  }

  listPortfolioTrades(owner: string, limit = 500): PortfolioTrade[] {
    const deployment = this.deployment();
    if (!deployment) return [];
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), 2_000);
    const rows = this.db.prepare(`
      SELECT tx_hash AS txHash, owner, market_id AS marketId, side, action, usdc, shares,
        ledger, observed_at AS observedAt, source, vault
      FROM portfolio_trades
      WHERE vault = ? AND owner = ?
      ORDER BY observed_at DESC, ledger DESC, tx_hash DESC
      LIMIT ?
    `).all(deployment.vault, owner, bounded) as Array<PortfolioTrade & { source: PortfolioSource }>;
    return rows.map((row) => ({
      ...row,
      ledger: row.ledger === null ? undefined : row.ledger,
      source: row.source,
    }));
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
