import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { generatePrivateKey } from "viem/accounts";
import { canonicalTerms, type MarketTerms } from "../../src/lib/terms";
import { Journal, sha256 } from "../../src/server/journal";
import { runWorker } from "../../src/server/worker";
import { rpcServer } from "./rpc-fixture";

test("worker boot validates configuration, binds the journal, and exits after one scan or an abort", async (t) => {
  const originalEnvironment = process.env;
  const directory = mkdtempSync(join(tmpdir(), "prediction-worker-boot-"));
  t.after(() => {
    process.env = originalEnvironment;
    rmSync(directory, { recursive: true, force: true });
  });
  const startingLedger = 100;
  const vault = StrKey.encodeContract(Buffer.alloc(32, 5));
  const resolver = `0x${"11".repeat(20)}`;
  const dbPath = join(directory, "journal.sqlite");
  let latestLedger = startingLedger;
  let oldestLedger = 1;
  let abort: AbortController | undefined;
  const readLedgers: (number | undefined)[] = [];
  const endpoint = await rpcServer<{ startLedger?: number }>(t, ({ method, params }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    if (method === "getHealth") return { oldestLedger, latestLedger };
    assert.equal(method, "getEvents");
    readLedgers.push(params?.startLedger);
    abort?.abort();
    const position = (BigInt(latestLedger) << 32n) + 0xffff_ffffn;
    return { events: [], oldestLedger, latestLedger, cursor: `${String(position).padStart(19, "0")}-4294967295` };
  });
  const environment: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    APP_DB_PATH: dbPath,
    NEXT_PUBLIC_STELLAR_VAULT: vault,
    STELLAR_START_LEDGER: String(startingLedger),
    STELLAR_RELAYER_SECRET: Keypair.random().secret(),
    STELLAR_RPC_URL: endpoint,
    GENLAYER_NETWORK: "studio-dev",
    GENLAYER_RPC_URL: endpoint,
    GENLAYER_CONTRACT_ADDRESS: resolver,
    GENLAYER_SIGNER_KEY: generatePrivateKey(),
    CCTP_EVM_RELAYER_KEY: generatePrivateKey(),
    BASE_SEPOLIA_RPC_URL: endpoint,
    ARBITRUM_SEPOLIA_RPC_URL: endpoint,
  };
  process.env = { ...environment, STELLAR_START_LEDGER: "0" };
  const once = { signal: new AbortController().signal, once: true };
  await assert.rejects(runWorker(once), /positive Stellar ledger/i);
  process.env = { ...environment, GENLAYER_NETWORK: "unknown" };
  await assert.rejects(runWorker(once), /unsupported GenLayer network/i);
  process.env = { ...environment, GENLAYER_RESOLUTION_LOOKUP: "unknown" };
  await assert.rejects(runWorker(once), /unsupported GenLayer resolution lookup/i);
  process.env = { ...environment, GENLAYER_RPC_URL: "http://rpc.example.org" };
  await assert.rejects(runWorker(once), /requires HTTPS or a local HTTP endpoint/i);

  process.env = environment;
  await runWorker(once);
  assert.deepEqual(readLedgers, [startingLedger]);
  const journal = new Journal(dbPath);
  try {
    assert.deepEqual(journal.getCursor(), { ledger: startingLedger + 1 });
    journal.bindDeployment(vault, `studio-dev:${resolver}`);
    assert.throws(() => journal.bindDeployment(vault, `bradbury:${resolver}`), /another deployment/i);
  } finally {
    journal.close();
  }
  abort = new AbortController();
  latestLedger++;
  await runWorker({ signal: abort.signal });
  assert.deepEqual(readLedgers, [startingLedger, startingLedger + 1]);

  latestLedger = startingLedger + 3;
  oldestLedger = latestLedger;
  await assert.rejects(runWorker(once), /cursor is older than RPC history/i);
  assert.deepEqual(readLedgers, [startingLedger, startingLedger + 1]);

  const relayedTerms: MarketTerms = {
    version: 1, question: "Will the relayed terms survive worker boot?", source_kind: "official",
    source_url: "https://example.com/relayed", source_event_id: "relayed-1",
    resolution_rule: "Use the published result.", void_rule: "Void if the source withdraws the result.",
    closes_at: 1_900_000_000, resolves_at: 1_900_000_060, resolve_by: 1_900_001_000,
  };
  const relayedCanonical = canonicalTerms(relayedTerms);
  const relayedHash = sha256(relayedCanonical);
  process.env = { ...environment, WORKER_TERMS_HASH: relayedHash, WORKER_TERMS: relayedCanonical };
  oldestLedger = 1;
  latestLedger = startingLedger + 4;
  await runWorker(once);
  const relayedJournal = new Journal(dbPath);
  try {
    assert.equal(relayedJournal.getTerms(relayedHash), relayedCanonical);
  } finally { relayedJournal.close(); }
  process.env = { ...environment, WORKER_TERMS_HASH: relayedHash };
  await assert.rejects(runWorker(once), /provided together/i);
});
