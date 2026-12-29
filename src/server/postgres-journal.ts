import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import type { MarketMetadata } from "../lib/market-metadata.ts";
import type { PortfolioTrade } from "../lib/portfolio.ts";
import {
  EmailOwnerTakenError,
  JournalDeploymentMismatch,
  hash32,
  sha256,
  withdrawalKey,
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
import type { JournalStore } from "./journal-store.ts";

const { Pool } = pg;
type Client = pg.PoolClient;
type Row = { data?: unknown; progress?: unknown; value?: unknown; canonical?: string };
type Table = "markets" | "withdrawals";
type Deployment = { vault: string; resolver?: string };
type TelegramRow = {
  update_id: string | number;
  payload: string;
  status: TelegramEnqueueState | "pending";
  attempts: number;
  available_at: string | number;
  lease_until: string | number;
  received_at: string | number;
  claim_token?: string | null;
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS metadata (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS terms (
    hash TEXT PRIMARY KEY,
    canonical TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS markets (
    id TEXT PRIMARY KEY,
    data JSONB NOT NULL,
    progress JSONB NOT NULL,
    seq BIGSERIAL UNIQUE NOT NULL
  );
  CREATE TABLE IF NOT EXISTS withdrawals (
    id TEXT PRIMARY KEY,
    data JSONB NOT NULL,
    progress JSONB NOT NULL,
    seq BIGSERIAL UNIQUE NOT NULL
  );
  CREATE TABLE IF NOT EXISTS worker_lease (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    token TEXT NOT NULL,
    expires BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS market_metadata (
    market_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    data JSONB NOT NULL,
    synced_at BIGINT NOT NULL,
    UNIQUE (source, source_id)
  );
  CREATE INDEX IF NOT EXISTS withdrawals_owner ON withdrawals ((data->>'owner'));
  CREATE INDEX IF NOT EXISTS market_metadata_source ON market_metadata (source, source_id);
  CREATE TABLE IF NOT EXISTS market_price_history (
    market_id TEXT NOT NULL,
    observed_at BIGINT NOT NULL,
    yes_price DOUBLE PRECISION,
    no_price DOUBLE PRECISION,
    volume DOUBLE PRECISION,
    liquidity DOUBLE PRECISION,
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
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS profiles_telegram ON profiles (telegram_chat_id);
  CREATE TABLE IF NOT EXISTS telegram_links (
    code TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS telegram_links_owner ON telegram_links (owner);
  CREATE TABLE IF NOT EXISTS telegram_updates (
    update_id BIGINT PRIMARY KEY,
    payload TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at BIGINT NOT NULL,
    lease_until BIGINT NOT NULL DEFAULT 0,
    claim_token TEXT,
    received_at BIGINT NOT NULL,
    completed_at BIGINT,
    last_error TEXT
  );
  CREATE INDEX IF NOT EXISTS telegram_updates_due ON telegram_updates (status, available_at);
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
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS telegram_intents_owner ON telegram_intents (owner, created_at);
  CREATE TABLE IF NOT EXISTS portfolio_trades (
    vault TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    owner TEXT NOT NULL,
    market_id TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('Yes', 'No')),
    action TEXT NOT NULL CHECK (action IN ('Buy', 'Sell')),
    usdc TEXT NOT NULL,
    shares TEXT NOT NULL,
    ledger BIGINT,
    observed_at BIGINT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('wallet', 'passkey', 'telegram')),
    created_at BIGINT NOT NULL,
    PRIMARY KEY (vault, tx_hash)
  );
  CREATE INDEX IF NOT EXISTS portfolio_trades_owner ON portfolio_trades (vault, owner, observed_at);
  CREATE TABLE IF NOT EXISTS email_accounts (
    email TEXT PRIMARY KEY,
    auth_user_id TEXT NOT NULL,
    name TEXT,
    owner TEXT UNIQUE,
    account_id TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS email_sessions (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS email_sessions_email ON email_sessions (email);
  CREATE INDEX IF NOT EXISTS email_sessions_expiry ON email_sessions (expires_at);
`;

function publicWithdrawal(withdrawal: Withdrawal): PublicWithdrawal {
  const { sourceMessage: _sourceMessage, message: _message, attestation: _attestation, mint: _mint,
    mintHistory: _mintHistory, scanTo: _scan, retryAt: _retryAt, destinationFinalized, ...publicRow } = withdrawal;
  if (!destinationFinalized && (publicRow.state === "MINTED" || publicRow.destinationTxHash)) {
    const { destinationTxHash: _candidateHash, ...pending } = publicRow;
    return { ...pending, state: "MINT_SUBMITTED" };
  }
  return publicRow;
}

function object<T>(value: unknown): T {
  return typeof value === "string" ? JSON.parse(value) as T : value as T;
}

export class PostgresJournal implements JournalStore {
  private readonly pool: pg.Pool;
  private readonly schema?: string;
  private ready?: Promise<void>;
  private closed = false;

  constructor(connectionString: string, options: { schema?: string } = {}) {
    if (options.schema && !/^[a-z_][a-z0-9_]{0,62}$/.test(options.schema)) {
      throw new Error("Postgres journal schema must be a lowercase SQL identifier");
    }
    this.schema = options.schema;
    this.pool = new Pool({
      connectionString,
      max: 4,
      connectionTimeoutMillis: 30_000,
      idleTimeoutMillis: 10_000,
      allowExitOnIdle: true,
      application_name: "verdict-journal",
    });
    this.pool.on("error", (error) => console.error("Postgres journal pool:", error.message));
  }

  private initialize() {
    this.ready ??= (async () => {
      const client = await this.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(723108671)");
        if (this.schema) await client.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
        await this.setSearchPath(client, true);
        await client.query(SCHEMA);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })();
    return this.ready.catch((error) => {
      this.ready = undefined;
      throw error;
    });
  }

  private async transaction<T>(work: (client: Client) => Promise<T>): Promise<T> {
    await this.initialize();
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      await this.setSearchPath(client, true);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }

  async bindVault(vault: string) {
    if (!vault) throw new Error("Configure the Stellar vault before opening its journal");
    await this.transaction(async (client) => {
      await this.ensureDeployment(client, vault);
      const deployment = await this.lockDeployment(client);
      if (deployment.vault !== vault) throw new JournalDeploymentMismatch();
    });
  }

  async bindDeployment(vault: string, resolver: string) {
    if (!vault || !resolver) throw new Error("Configure the Stellar vault and GenLayer resolver before opening their journal");
    await this.transaction(async (client) => {
      await this.ensureDeployment(client, vault);
      const deployment = await this.lockDeployment(client);
      if (deployment.vault !== vault || (deployment.resolver && deployment.resolver !== resolver)) {
        throw new JournalDeploymentMismatch();
      }
      if (!deployment.resolver) {
        await client.query("UPDATE metadata SET value = $1::jsonb WHERE key = 'deployment'",
          [JSON.stringify({ vault, resolver })]);
      }
    });
  }

  async migrateVault(vault: string): Promise<VaultMigrationSummary> {
    if (!vault) throw new Error("Configure the Stellar vault before migrating its journal");
    return this.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(723108671)");
      const deploymentResult = await client.query<{ value: Deployment | string }>(
        "SELECT value FROM metadata WHERE key = 'deployment' FOR UPDATE",
      );
      const stored = deploymentResult.rows[0]?.value;
      const existing = typeof stored === "string" ? JSON.parse(stored) as Deployment : stored;
      const count = async (table: string) => {
        const result = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
        return Number(result.rows[0]?.n ?? 0);
      };
      const preserved = {
        profiles: await count("profiles"),
        telegramLinks: await count("telegram_links"),
        telegramUpdates: await count("telegram_updates"),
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
      const summary: VaultMigrationSummary = {
        previousVault: existing?.vault ?? null,
        vault,
        changed: true,
        cleared: {
          markets: await count("markets"),
          withdrawals: await count("withdrawals"),
          marketMetadata: await count("market_metadata"),
          marketPriceHistory: await count("market_price_history"),
          telegramIntents: await count("telegram_intents"),
        },
        preserved,
      };
      await client.query("DELETE FROM markets");
      await client.query("DELETE FROM withdrawals");
      await client.query("DELETE FROM market_metadata");
      await client.query("DELETE FROM market_price_history");
      await client.query("DELETE FROM telegram_intents");
      await client.query("DELETE FROM metadata WHERE key IN ('deployment', 'stellar_cursor')");
      await client.query("INSERT INTO metadata (key, value) VALUES ('deployment', $1::jsonb)", [JSON.stringify({ vault })]);
      return summary;
    });
  }

  async putTerms(termsHash: string, canonicalTerms: string) {
    const hash = hash32(termsHash);
    if (sha256(canonicalTerms) !== hash) throw new Error("Terms hash does not match their bytes");
    const value: unknown = JSON.parse(canonicalTerms);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Terms must be a JSON object");
    await this.transaction(async (client) => {
      await client.query("INSERT INTO terms (hash, canonical) VALUES ($1, $2) ON CONFLICT (hash) DO NOTHING",
        [hash, canonicalTerms]);
      const stored = await client.query<Row>("SELECT canonical FROM terms WHERE hash = $1", [hash]);
      if (stored.rows[0]?.canonical !== canonicalTerms) throw new Error("Stored terms differ from the submitted bytes");
    });
  }

  async getTerms(termsHash: string) {
    const result = await this.query<Row>("SELECT canonical FROM terms WHERE hash = $1", [hash32(termsHash)]);
    return result.rows[0]?.canonical;
  }

  async getTermsMany(termsHashes: string[]) {
    const unique = [...new Set(termsHashes)];
    const hashes = [...new Set(unique.map(hash32))];
    if (!hashes.length) return new Map<string, string>();
    const result = await this.query<{ hash: string; canonical: string }>(
      "SELECT hash, canonical FROM terms WHERE hash = ANY($1::text[])", [hashes]);
    const stored = new Map(result.rows.map(row => [row.hash, row.canonical]));
    const terms = new Map<string, string>();
    for (const hash of unique) {
      const canonical = stored.get(hash32(hash));
      if (canonical) terms.set(hash, canonical);
    }
    return terms;
  }

  async getCursor() {
    await this.initialize();
    const value = await this.readMetadata("stellar_cursor");
    return value === undefined ? undefined : object<Cursor>(value);
  }

  async ingest(events: VaultEvent[], cursor: Cursor) {
    await this.transaction(async (client) => {
      await client.query(
        "INSERT INTO metadata (key, value) VALUES ('stellar_cursor', $1::jsonb) ON CONFLICT (key) DO NOTHING",
        [JSON.stringify(cursor)],
      );
      const row = await client.query<Row>("SELECT value FROM metadata WHERE key = 'stellar_cursor' FOR UPDATE");
      const previous = object<Cursor>(row.rows[0]!.value);
      if (cursor.ledger < previous.ledger) throw new Error("Stellar event cursor moved backwards");
      for (const event of events) await this.ingestEvent(client, event);
      await client.query("UPDATE metadata SET value = $1::jsonb WHERE key = 'stellar_cursor'",
        [JSON.stringify(cursor)]);
    });
  }

  async recordConfirmedMarket(data: MarketData) {
    if (!data.sourceTxHash) throw new Error("A confirmed market requires its Stellar creation transaction");
    const market = { ...data, sourceTxHash: hash32(data.sourceTxHash) };
    await this.transaction((client) => this.ingestEvent(client, { kind: "market", data: market }));
  }

  async listMarkets() {
    return (await this.markets()).map(({ attempt: _attempt, resolution: _resolution, settlement: _settlement,
      voided: _voided, retryAt: _retryAt, pendingChecks: _pendingChecks, revertChecks: _revertChecks, ...market }) => market);
  }

  async upsertMarketMetadata(metadata: MarketMetadata) {
    await this.query(`
      INSERT INTO market_metadata (market_id, source, source_id, data, synced_at)
      VALUES ($1, $2, $3, $4::jsonb, $5)
      ON CONFLICT (market_id) DO UPDATE SET source = EXCLUDED.source, source_id = EXCLUDED.source_id,
        data = EXCLUDED.data, synced_at = EXCLUDED.synced_at
    `, [metadata.marketId, metadata.source, metadata.sourceId, JSON.stringify(metadata), metadata.syncedAt]);
  }

  async listMarketMetadata() {
    const rows = await this.query<Row>("SELECT data FROM market_metadata ORDER BY synced_at DESC");
    return rows.rows.map(row => object<MarketMetadata>(row.data));
  }

  async recordMarketPrice(point: MarketPricePoint) {
    await this.query(`
      INSERT INTO market_price_history
        (market_id, observed_at, yes_price, no_price, volume, liquidity, source)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (market_id, observed_at, source) DO NOTHING
    `, [point.marketId, point.observedAt, point.yes ?? null, point.no ?? null,
      point.volume ?? null, point.liquidity ?? null, point.source]);
  }

  async listMarketPrices(marketId: string, since = 0, limit = 1_000) {
    const rows = await this.query<Row>(`
      SELECT market_id AS "marketId", observed_at::double precision AS "observedAt", yes_price AS yes, no_price AS no,
        volume, liquidity, source
      FROM market_price_history WHERE market_id = $1 AND observed_at >= $2
      ORDER BY observed_at ASC LIMIT $3
    `, [marketId, since, Math.min(Math.max(limit, 1), 5_000)]);
    return rows.rows.map(row => ({ ...row, observedAt: Number((row as Row & { observedAt?: unknown }).observedAt) })) as MarketPricePoint[];
  }

  async getProfile(owner: string) {
    const rows = await this.query<UserProfile>(`
      SELECT owner, username, display_name AS "displayName", bio, avatar,
        telegram_chat_id AS "telegramChatId", telegram_username AS "telegramUsername",
        created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"
      FROM profiles WHERE owner = $1
    `, [owner]);
    return rows.rows[0];
  }

  async findProfileByUsername(username: string) {
    const rows = await this.query<UserProfile>(`
      SELECT owner, username, display_name AS "displayName", bio, avatar,
        telegram_chat_id AS "telegramChatId", telegram_username AS "telegramUsername",
        created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"
      FROM profiles WHERE username = $1
    `, [username]);
    return rows.rows[0];
  }

  async saveProfile(owner: string, patch: ProfilePatch) {
    const now = Math.floor(Date.now() / 1_000);
    return this.transaction(async (client) => {
      const current = await client.query<UserProfile>(`
        SELECT owner, username, display_name AS "displayName", bio, avatar,
          telegram_chat_id AS "telegramChatId", telegram_username AS "telegramUsername",
          created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"
        FROM profiles WHERE owner = $1 FOR UPDATE
      `, [owner]);
      const existing = current.rows[0];
      const next = {
        username: patch.username === undefined ? existing?.username : patch.username,
        displayName: patch.displayName === undefined ? existing?.displayName : patch.displayName,
        bio: patch.bio === undefined ? existing?.bio : patch.bio,
        avatar: patch.avatar === undefined ? existing?.avatar : patch.avatar,
      };
      const result = await client.query<UserProfile>(`
        INSERT INTO profiles (owner, username, display_name, bio, avatar, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (owner) DO UPDATE SET username = EXCLUDED.username, display_name = EXCLUDED.display_name,
          bio = EXCLUDED.bio, avatar = EXCLUDED.avatar, updated_at = EXCLUDED.updated_at
        RETURNING owner, username, display_name AS "displayName", bio, avatar,
          telegram_chat_id AS "telegramChatId", telegram_username AS "telegramUsername",
          created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"
      `, [owner, next.username ?? null, next.displayName ?? null, next.bio ?? null, next.avatar ?? null,
        existing?.createdAt ?? now, now]);
      return result.rows[0]!;
    });
  }

  async createTelegramLink(owner: string, code: string, expires: number) {
    const now = Math.floor(Date.now() / 1_000);
    await this.transaction(async (client) => {
      await client.query(`
        INSERT INTO profiles (owner, created_at, updated_at) VALUES ($1, $2, $2)
        ON CONFLICT (owner) DO NOTHING
      `, [owner, now]);
      await client.query("DELETE FROM telegram_links WHERE owner = $1 OR expires_at <= $2", [owner, now]);
      await client.query("INSERT INTO telegram_links (code, owner, expires_at, created_at) VALUES ($1, $2, $3, $4)",
        [code, owner, expires, now]);
    });
  }

  async consumeTelegramLink(code: string, chatId: string, username: string | undefined, now = Math.floor(Date.now() / 1_000)) {
    return this.transaction(async (client) => {
      const link = await client.query<{ owner: string }>(
        "SELECT owner FROM telegram_links WHERE code = $1 AND expires_at > $2 FOR UPDATE", [code, now]);
      const owner = link.rows[0]?.owner;
      if (!owner) return undefined;
      await client.query("UPDATE profiles SET telegram_chat_id = NULL, telegram_username = NULL WHERE telegram_chat_id = $1", [chatId]);
      await client.query("UPDATE profiles SET telegram_chat_id = $1, telegram_username = $2, updated_at = $3 WHERE owner = $4",
        [chatId, username ?? null, now, owner]);
      await client.query("DELETE FROM telegram_links WHERE code = $1", [code]);
      return owner;
    });
  }

  async clearTelegramLink(owner: string) {
    await this.query("UPDATE profiles SET telegram_chat_id = NULL, telegram_username = NULL, updated_at = $1 WHERE owner = $2",
      [Math.floor(Date.now() / 1_000), owner]);
  }

  async getProfileByTelegram(chatId: string) {
    const rows = await this.query<UserProfile>(`
      SELECT owner, username, display_name AS "displayName", bio, avatar,
        telegram_chat_id AS "telegramChatId", telegram_username AS "telegramUsername",
        created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"
      FROM profiles WHERE telegram_chat_id = $1
    `, [chatId]);
    return rows.rows[0];
  }

  async saveEmailAccount(input: { email: string; authUserId: string; name?: string }) {
    const now = Math.floor(Date.now() / 1_000);
    await this.query(`
      INSERT INTO email_accounts (email, auth_user_id, name, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $4)
      ON CONFLICT (email) DO UPDATE SET auth_user_id = EXCLUDED.auth_user_id,
        name = COALESCE(EXCLUDED.name, email_accounts.name), updated_at = EXCLUDED.updated_at
    `, [input.email, input.authUserId, input.name ?? null, now]);
  }

  async getEmailAccount(email: string): Promise<EmailAccount | undefined> {
    const rows = await this.query<EmailAccount>(`
      SELECT email, auth_user_id AS "authUserId", name, owner, account_id AS "accountId",
        created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"
      FROM email_accounts WHERE email = $1
    `, [email]);
    return rows.rows[0];
  }

  async bindEmailOwner(email: string, owner: string, accountId: string): Promise<EmailAccount> {
    const now = Math.floor(Date.now() / 1_000);
    try {
      return await this.transaction(async (client) => {
        const account = await client.query<{ email: string }>(
          "SELECT email FROM email_accounts WHERE email = $1 FOR UPDATE", [email]);
        if (!account.rows[0]) throw new Error("Email account not found.");
        const taken = await client.query<{ email: string }>(
          "SELECT email FROM email_accounts WHERE owner = $1 AND email <> $2", [owner, email]);
        if (taken.rows[0]) throw new EmailOwnerTakenError();
        const updated = await client.query<EmailAccount>(`
          UPDATE email_accounts SET owner = $1, account_id = $2, updated_at = $3 WHERE email = $4
          RETURNING email, auth_user_id AS "authUserId", name, owner, account_id AS "accountId",
            created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"
        `, [owner, accountId, now, email]);
        return updated.rows[0]!;
      });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && String(error.code) === "23505") {
        throw new EmailOwnerTakenError();
      }
      throw error;
    }
  }

  async createEmailSession(tokenHash: string, email: string, expiresAt: number) {
    const now = Math.floor(Date.now() / 1_000);
    await this.transaction(async (client) => {
      await client.query("DELETE FROM email_sessions WHERE expires_at <= $1", [now]);
      await client.query("INSERT INTO email_sessions (token_hash, email, expires_at, created_at) VALUES ($1, $2, $3, $4)",
        [tokenHash, email, expiresAt, now]);
    });
  }

  async getEmailSession(tokenHash: string, now = Math.floor(Date.now() / 1_000)): Promise<EmailSessionRecord | undefined> {
    const rows = await this.query<EmailSessionRecord>(`
      SELECT a.email, a.auth_user_id AS "authUserId", a.name, a.owner, a.account_id AS "accountId",
        s.expires_at::double precision AS "expiresAt"
      FROM email_sessions s JOIN email_accounts a ON a.email = s.email
      WHERE s.token_hash = $1 AND s.expires_at > $2
    `, [tokenHash, now]);
    return rows.rows[0];
  }

  async deleteEmailSession(tokenHash: string) {
    await this.query("DELETE FROM email_sessions WHERE token_hash = $1", [tokenHash]);
  }

  async enqueueTelegramUpdate(updateId: number, payload: string, now = Date.now()): Promise<TelegramEnqueueState> {
    if (!Number.isSafeInteger(updateId) || updateId < 0) throw new Error("A Telegram update needs a safe numeric id");
    const result = await this.query<TelegramRow>(`
      INSERT INTO telegram_updates
        (update_id, payload, status, attempts, available_at, lease_until, received_at)
      VALUES ($1, $2, 'pending', 0, $3, 0, $3)
      ON CONFLICT (update_id) DO UPDATE SET update_id = EXCLUDED.update_id
      RETURNING update_id, payload, status, attempts, available_at, lease_until, received_at, claim_token
    `, [updateId, payload, now]);
    const row = result.rows[0]!;
    if (row.status === "done") return "done";
    if (row.status === "failed") return "failed";
    if (row.status === "processing" && Number(row.lease_until) > now) return "processing";
    return "queued";
  }

  async claimTelegramUpdate(updateId: number, now = Date.now(), leaseMs = 60_000): Promise<TelegramOutboxItem | undefined> {
    return this.transaction(async (client) => {
      const result = await client.query<TelegramRow>(`
        SELECT update_id, payload, status, attempts, available_at, lease_until, received_at, claim_token
        FROM telegram_updates WHERE update_id = $1 FOR UPDATE
      `, [updateId]);
      const row = result.rows[0];
      if (!row || row.status === "done" || row.status === "failed") return undefined;
      if (row.status === "processing" && Number(row.lease_until) > now) return undefined;
      const claimToken = randomUUID();
      await client.query(`
        UPDATE telegram_updates
        SET status = 'processing', attempts = attempts + 1, claim_token = $1, lease_until = $2
        WHERE update_id = $3
      `, [claimToken, now + leaseMs, updateId]);
      return {
        updateId: Number(row.update_id),
        payload: row.payload,
        attempts: Number(row.attempts) + 1,
        claimToken,
        availableAt: Number(row.available_at),
        receivedAt: Number(row.received_at),
      };
    });
  }

  async claimTelegramUpdates(limit: number, now = Date.now(), leaseMs = 60_000): Promise<TelegramOutboxItem[]> {
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), 50);
    return this.transaction(async (client) => {
      const result = await client.query<TelegramRow>(`
        SELECT update_id, payload, status, attempts, available_at, lease_until, received_at, claim_token
        FROM telegram_updates
        WHERE (status = 'pending' AND available_at <= $1) OR (status = 'processing' AND lease_until <= $1)
        ORDER BY received_at ASC, update_id ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      `, [now, bounded]);
      const items: TelegramOutboxItem[] = [];
      for (const row of result.rows) {
        const claimToken = randomUUID();
        await client.query(`
          UPDATE telegram_updates
          SET status = 'processing', attempts = attempts + 1, claim_token = $1, lease_until = $2
          WHERE update_id = $3
        `, [claimToken, now + leaseMs, row.update_id]);
        items.push({
          updateId: Number(row.update_id),
          payload: row.payload,
          attempts: Number(row.attempts) + 1,
          claimToken,
          availableAt: Number(row.available_at),
          receivedAt: Number(row.received_at),
        });
      }
      return items;
    });
  }

  async completeTelegramUpdate(updateId: number, claimToken: string, now = Date.now()) {
    const result = await this.query(`
      UPDATE telegram_updates
      SET status = 'done', completed_at = $1, claim_token = NULL, lease_until = 0, last_error = NULL
      WHERE update_id = $2 AND claim_token = $3 AND status = 'processing'
    `, [now, updateId, claimToken]);
    if (result.rowCount !== 1) throw new Error("Telegram update claim was lost before completion");
  }

  async failTelegramUpdate(updateId: number, claimToken: string, error: string, now: number, retryAt: number, maxAttempts: number) {
    await this.query(`
      UPDATE telegram_updates
      SET status = CASE WHEN attempts >= $1 THEN 'failed' ELSE 'pending' END,
        available_at = $2, claim_token = NULL, lease_until = 0, last_error = $3
      WHERE update_id = $4 AND claim_token = $5 AND status = 'processing'
    `, [Math.max(1, maxAttempts), retryAt, error.slice(0, 500), updateId, claimToken]);
  }

  async createTelegramIntent(intent: TelegramIntent): Promise<boolean> {
    const result = await this.query(`
      INSERT INTO telegram_intents
        (id, chat_id, owner, market_id, side, amount, status, tx_hash, shares, error, expires_at, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (id) DO NOTHING
    `, [intent.id, intent.chatId, intent.owner, intent.marketId, intent.side, intent.amount, intent.status,
      intent.txHash ?? null, intent.shares ?? null, intent.error ?? null, intent.expiresAt, intent.createdAt, intent.updatedAt]);
    return result.rowCount === 1;
  }

  async getTelegramIntent(id: string): Promise<TelegramIntent | undefined> {
    const result = await this.query<TelegramIntent>(`
      SELECT id, chat_id AS "chatId", owner, market_id AS "marketId", side, amount, status,
        tx_hash AS "txHash", shares, error, expires_at::double precision AS "expiresAt",
        created_at::double precision AS "createdAt", updated_at::double precision AS "updatedAt"
      FROM telegram_intents WHERE id = $1
    `, [id]);
    return result.rows[0];
  }

  async finishTelegramIntent(id: string, patch: Pick<TelegramIntent, "status" | "updatedAt"> & Partial<Pick<TelegramIntent, "txHash" | "shares" | "error">>) {
    await this.query(`
      UPDATE telegram_intents SET status = $1, tx_hash = COALESCE($2, tx_hash), shares = COALESCE($3, shares),
        error = $4, updated_at = $5 WHERE id = $6
    `, [patch.status, patch.txHash ?? null, patch.shares ?? null, patch.error?.slice(0, 500) ?? null, patch.updatedAt, id]);
  }

  async recordPortfolioTrade(trade: PortfolioTrade): Promise<boolean> {
    return this.transaction(async (client) => {
      const stored = await client.query<Row>("SELECT value FROM metadata WHERE key = 'deployment'");
      const deployment = stored.rows[0]?.value ? object<Deployment>(stored.rows[0].value) : undefined;
      if (deployment?.vault !== trade.vault) throw new JournalDeploymentMismatch();
      const result = await client.query(`
        INSERT INTO portfolio_trades
          (vault, tx_hash, owner, market_id, side, action, usdc, shares, ledger, observed_at, source, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (vault, tx_hash) DO NOTHING
      `, [trade.vault, trade.txHash, trade.owner, trade.marketId, trade.side, trade.action,
        trade.usdc, trade.shares, trade.ledger ?? null, trade.observedAt, trade.source, Math.floor(Date.now() / 1_000)]);
      return result.rowCount === 1;
    });
  }

  async listPortfolioTrades(owner: string, limit = 500): Promise<PortfolioTrade[]> {
    const deployment = await this.readMetadata("deployment") as Deployment | undefined;
    if (!deployment?.vault) return [];
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), 2_000);
    const result = await this.query<Row & { ledger?: number | null; observedAt?: number }>(`
      SELECT tx_hash AS "txHash", owner, market_id AS "marketId", side, action, usdc, shares,
        ledger::double precision AS ledger, observed_at::double precision AS "observedAt", source, vault
      FROM portfolio_trades
      WHERE vault = $1 AND owner = $2
      ORDER BY observed_at DESC, ledger DESC, tx_hash DESC
      LIMIT $3
    `, [deployment.vault, owner, bounded]);
    return result.rows.map((row) => ({
      ...(row as unknown as PortfolioTrade),
      ledger: row.ledger === null || row.ledger === undefined ? undefined : Number(row.ledger),
      observedAt: Number(row.observedAt ?? 0),
    }));
  }

  async listWithdrawals() {
    return (await this.withdrawals()).map(publicWithdrawal);
  }

  async listWithdrawalsByOwner(owner: string, limit = 25) {
    const result = await this.query<Row>(`
      SELECT data, progress FROM withdrawals
      WHERE data->>'owner' = $1 ORDER BY seq DESC LIMIT $2
    `, [owner, limit]);
    return result.rows.map((row) => publicWithdrawal({
      ...object<WithdrawalData>(row.data),
      ...object<WithdrawalProgress>(row.progress),
    }));
  }

  async markets() {
    return this.readRows<Market>("markets");
  }

  async withdrawals() {
    return this.readRows<Withdrawal>("withdrawals");
  }

  async updateMarket(id: string, patch: Partial<MarketProgress>) {
    await this.updateProgress("markets", id, patch);
  }

  async updateWithdrawal(withdrawal: Pick<WithdrawalData, "owner" | "id">, patch: Partial<WithdrawalProgress>) {
    await this.updateProgress("withdrawals", withdrawalKey(withdrawal), patch);
  }

  async acquireLease(now: number, duration: number) {
    const token = randomUUID();
    const result = await this.query(`
      INSERT INTO worker_lease (id, token, expires) VALUES (1, $1, $2)
      ON CONFLICT (id) DO UPDATE SET token = excluded.token, expires = excluded.expires
      WHERE worker_lease.expires <= $3
      RETURNING token
    `, [token, now + duration, now]);
    return result.rowCount === 1 ? token : undefined;
  }

  async renewLease(token: string, now: number, duration: number) {
    const result = await this.query(
      "UPDATE worker_lease SET expires = $1 WHERE token = $2 AND expires > $3",
      [now + duration, token, now],
    );
    if (result.rowCount !== 1) throw new Error("Worker lease expired");
  }

  async releaseLease(token: string) {
    await this.query("DELETE FROM worker_lease WHERE token = $1", [token]);
  }

  private async query<T extends pg.QueryResultRow = Row>(text: string, values: unknown[] = []) {
    return this.transaction((client) => client.query<T>(text, values));
  }

  private async setSearchPath(client: Client, local: boolean) {
    const scope = local ? "LOCAL " : "";
    await client.query(`SET ${scope}search_path TO ${this.schema ?? "public"}`);
  }

  private async connect() {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return await this.pool.connect();
      } catch (error) {
        lastError = error;
        if (attempt < 3) await delay(750 * 2 ** attempt);
      }
    }
    throw lastError;
  }

  private async ensureDeployment(client: Client, vault: string) {
    await client.query(
      "INSERT INTO metadata (key, value) VALUES ('deployment', $1::jsonb) ON CONFLICT (key) DO NOTHING",
      [JSON.stringify({ vault })],
    );
  }

  private async lockDeployment(client: Client) {
    const row = await client.query<Row>("SELECT value FROM metadata WHERE key = 'deployment' FOR UPDATE");
    return object<Deployment>(row.rows[0]!.value);
  }

  private async readMetadata(key: string) {
    const row = await this.query<Row>("SELECT value FROM metadata WHERE key = $1", [key]);
    return row.rows[0]?.value;
  }

  private async ingestEvent(client: Client, event: VaultEvent) {
    if (event.kind === "withdrawal") {
      await this.insert(client, "withdrawals", withdrawalKey(event.data), event.data, { state: "BURNED" });
      return;
    }
    await this.insert(client, "markets", event.data.id, event.data, { state: "OPEN" });
    if (event.kind !== "settlement") return;
    const current = await this.lockProgress<MarketProgress>(client, "markets", event.data.id);
    if (current.value.state === "SETTLED" && (current.value.outcome !== event.settlement.outcome
      || current.value.genlayerTx !== event.settlement.genlayerTx
      || current.value.evidenceHash !== event.settlement.evidenceHash
      || (current.value.settlementTx && current.value.settlementTx !== event.settlement.settlementTx))) {
      throw new Error(`Conflicting Stellar settlement for market ${event.data.id}`);
    }
    const candidate = current.value.resolution;
    const evidence = candidate && candidate.evidenceHash === event.settlement.evidenceHash
      && candidate.genlayerTx === event.settlement.genlayerTx && candidate.outcome === event.settlement.outcome
      ? candidate.evidence : current.value.evidence;
    await this.writeProgress(client, "markets", event.data.id, current.progress, {
      ...event.settlement, genlayerTx: event.settlement.genlayerTx, evidenceHash: event.settlement.evidenceHash,
      state: "SETTLED", evidence, attempt: undefined, resolution: undefined, settlement: undefined, voided: undefined,
      retryAt: undefined, error: undefined,
    });
  }

  private async insert(client: Client, table: Table, id: string, data: MarketData | WithdrawalData,
    progress: MarketProgress | WithdrawalProgress) {
    const row = await client.query<Row>(`SELECT data FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
    if (!row.rows.length) {
      await client.query(`INSERT INTO ${table} (id, data, progress) VALUES ($1, $2::jsonb, $3::jsonb)`,
        [id, JSON.stringify(data), JSON.stringify(progress)]);
      return;
    }
    const existing = object<Record<string, unknown>>(row.rows[0]!.data);
    const conflict = Object.entries(data).some(([key, value]) =>
      value !== undefined && existing[key] !== undefined && existing[key] !== value);
    if (conflict) throw new Error(`Conflicting vault event for ${table} ${id}`);
    if (!existing.sourceTxHash && data.sourceTxHash) {
      await client.query(`UPDATE ${table} SET data = $1::jsonb WHERE id = $2`,
        [JSON.stringify({ ...existing, sourceTxHash: data.sourceTxHash }), id]);
    }
  }

  private async readRows<T>(table: Table) {
    const rows = await this.query<Row>(`SELECT data, progress FROM ${table} ORDER BY seq`);
    return rows.rows.map((row) => ({
      ...object<Record<string, unknown>>(row.data),
      ...object<Record<string, unknown>>(row.progress),
    }) as T);
  }

  private async lockProgress<T extends MarketProgress | WithdrawalProgress>(client: Client, table: Table, id: string) {
    const row = await client.query<Row>(`SELECT progress FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
    if (!row.rows.length) throw new Error(`Unknown ${table} ${id}`);
    const value = object<T>(row.rows[0]!.progress);
    return { progress: JSON.stringify(value), value };
  }

  private async writeProgress(client: Client, table: Table, id: string, previous: string,
    patch: Partial<MarketProgress | WithdrawalProgress>) {
    const next = JSON.parse(previous) as Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    await client.query(`UPDATE ${table} SET progress = $1::jsonb WHERE id = $2`, [JSON.stringify(next), id]);
  }

  private async updateProgress(table: Table, id: string, patch: Partial<MarketProgress | WithdrawalProgress>) {
    await this.transaction(async (client) => {
      const current = await this.lockProgress(client, table, id);
      await this.writeProgress(client, table, id, current.progress, patch);
    });
  }
}
