import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const path = process.env.APP_DB_PATH || process.env.DATABASE_URL || ".data/markets.sqlite";
if (path === ":memory:") process.exit(0);
if (/^postgres(?:ql)?:\/\//i.test(path)) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: path, max: 1, connectionTimeoutMillis: 10_000 });
  try {
    const result = await pool.query("SELECT count(*)::int AS tables FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('metadata', 'terms', 'markets', 'withdrawals', 'worker_lease')");
    if (Number(result.rows[0]?.tables) !== 5) throw new Error("Postgres journal schema is incomplete");
    console.log("Postgres journal reachable and schema verified.");
  } finally {
    await pool.end();
  }
  process.exit(0);
}
if (!existsSync(path)) {
  console.log(`No journal at ${path}; nothing to checkpoint.`);
  process.exit(0);
}
mkdirSync(dirname(path), { recursive: true });
const db = new DatabaseSync(path);
try {
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);");
  const result = db.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
  const integrity = String(result?.integrity_check ?? Object.values(result ?? {})[0] ?? "unknown");
  if (integrity !== "ok") throw new Error(`Journal integrity check failed: ${integrity}`);
  console.log(`Journal checkpointed and verified: ${path}`);
} finally {
  db.close();
}
