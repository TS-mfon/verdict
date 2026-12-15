import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Account, Address, Contract, Keypair, Networks, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { GET, POST } from "../src/app/api/markets/route.ts";
import { bytes32, i128, newStellarRpc, submitStellar, toHex, u64, variant } from "../src/lib/stellar.ts";
import { canonicalTerms, hashTerms, type MarketTerms } from "../src/lib/terms.ts";
import { Journal } from "../src/server/journal.ts";
import { rpcServer } from "./worker/rpc-fixture.ts";

const curator = Keypair.random();
const vault = StrKey.encodeContract(Buffer.alloc(32, 9));
const terms: MarketTerms = {
  version: 1, question: "Will the public forecast show snow?", source_kind: "official",
  source_url: "https://example.com/forecast", source_event_id: "forecast-2029",
  resolution_rule: "Use the final forecast for the published event ID.", void_rule: "Void if the forecast is canceled.",
  closes_at: 1_900_000_000, resolves_at: 1_900_000_060, resolve_by: 1_900_001_000,
};
const commitment = await hashTerms(terms);

function createEnvelope(signer = curator, contract = vault, kind = "Pooled", seed = 0n) {
  const tx = new TransactionBuilder(new Account(curator.publicKey(), "5"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call("create_market", bytes32(commitment), u64(terms.closes_at), u64(terms.resolves_at),
      u64(terms.resolve_by), variant(kind), i128(seed)))
    .setTimeout(180).build();
  tx.sign(signer);
  return tx;
}

function fixtureReceipt(envelope: string, emitter = vault) {
  const sym = xdr.ScVal.scvSymbol;
  const fields = {
    closes_at: u64(terms.closes_at), creator: Address.fromString(curator.publicKey()).toScVal(), kind: variant("Pooled"),
    resolve_by: u64(terms.resolve_by), resolves_at: u64(terms.resolves_at), terms_hash: bytes32(commitment),
  };
  const data = xdr.ScVal.scvMap(Object.entries(fields).map(([key, val]) => new xdr.ScMapEntry({ key: sym(key), val })));
  const ext = xdr.ExtensionPoint.v0();
  const event = new xdr.ContractEvent({
    ext, type: xdr.ContractEventType.contract, contractId: new xdr.ContractId(StrKey.decodeContract(emitter)),
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [sym("mkt_new"), u64(7)], data })),
  });
  const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({
    ext, txChangesBefore: [], txChangesAfter: [], sorobanMeta: null, events: [], diagnosticEvents: [],
    operations: [new xdr.OperationMetaV2({ ext, changes: [], events: [event] })],
  }));
  return {
    status: "SUCCESS", envelopeXdr: envelope, resultMetaXdr: meta.toXdr("base64"),
    resultXdr: new xdr.TransactionResult({
      feeCharged: 100n, result: xdr.TransactionResultResult.txSuccess([]), ext: xdr.TransactionResultExt.v0(),
    }).toXdr("base64"),
  };
}

async function isolatedJournal(t: TestContext, rpcUrl = "http://127.0.0.1:1") {
  const directory = await mkdtemp(join(tmpdir(), "stellar-publish-"));
  const path = join(directory, "markets.sqlite");
  const environment = process.env;
  process.env = { ...environment, APP_DB_PATH: path, NEXT_PUBLIC_STELLAR_VAULT: vault,
    NEXT_PUBLIC_CURATOR_ADDRESS: curator.publicKey(), STELLAR_RPC_URL: rpcUrl };
  t.after(async () => { process.env = environment; await rm(directory, { recursive: true, force: true }); });
  return path;
}

async function githubRelay(t: TestContext) {
  const previous = {
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GITHUB_DISPATCH_TOKEN,
    fetch: globalThis.fetch,
  };
  process.env.GITHUB_REPOSITORY = "verdict-labs/markets";
  process.env.GITHUB_DISPATCH_TOKEN = "test-token";
  const dispatches: { url: string; body: { event_type?: string; client_payload?: Record<string, unknown> } }[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.startsWith("https://api.github.com/")) return previous.fetch(input, init);
    dispatches.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: 204 });
  };
  t.after(() => {
    globalThis.fetch = previous.fetch;
    if (previous.repository === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = previous.repository;
    if (previous.token === undefined) delete process.env.GITHUB_DISPATCH_TOKEN;
    else process.env.GITHUB_DISPATCH_TOKEN = previous.token;
  });
  return dispatches;
}

const post = (data: unknown) => POST(new Request("http://localhost/api/markets", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
}));

test("the curator can durably stage signed terms before any Stellar broadcast", async t => {
  const path = await isolatedJournal(t);
  const signed = createEnvelope();
  assert.equal((await post({ terms, txHash: toHex(signed.hash()), envelope: signed.toXDR() })).status, 202);
  const journal = new Journal(path);
  try {
    assert.equal(journal.getTerms(commitment), canonicalTerms(terms));
    assert.deepEqual(journal.listMarkets(), []);
  } finally { journal.close(); }
});

test("staging without a curator approval cannot grow the journal", async t => {
  const path = await isolatedJournal(t);
  const response = await post({ terms, txHash: "ab".repeat(32), staged: true });
  assert.equal(response.status, 400);
  const journal = new Journal(path);
  try {
    assert.equal(journal.getTerms(commitment), undefined);
    assert.deepEqual(journal.listMarkets(), []);
  } finally { journal.close(); }
  assert.equal((await post({ terms, txHash: "ab".repeat(32), staged: "yes" })).status, 400);
});

test("a signed curator approval can stage terms before the Stellar broadcast", async t => {
  const path = await isolatedJournal(t);
  const signed = createEnvelope();
  assert.equal((await post({ terms, txHash: toHex(signed.hash()), envelope: signed.toXDR(), staged: true })).status, 202);
  const journal = new Journal(path);
  try {
    assert.equal(journal.getTerms(commitment), canonicalTerms(terms));
    assert.deepEqual(journal.listMarkets(), []);
  } finally { journal.close(); }
});

test("staging relays the canonical terms to the settlement worker", async t => {
  await isolatedJournal(t);
  const dispatches = await githubRelay(t);
  const signed = createEnvelope();
  const response = await post({ terms, txHash: toHex(signed.hash()), envelope: signed.toXDR(), staged: true });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { staged: true, relayed: true });
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].url, "https://api.github.com/repos/verdict-labs/markets/dispatches");
  assert.equal(dispatches[0].body.event_type, "market-terms");
  assert.equal(dispatches[0].body.client_payload?.termsHash, commitment);
  assert.equal(dispatches[0].body.client_payload?.terms, canonicalTerms(terms));
});

test("staging refuses a creator, contract, or terms that do not match the approval", async t => {
  const path = await isolatedJournal(t);
  const missingCuratorSignature = createEnvelope(Keypair.random());
  const wrongVault = createEnvelope(curator, StrKey.encodeContract(Buffer.alloc(32, 3)));
  const signed = createEnvelope();
  for (const [tx, publishedTerms] of [
    [missingCuratorSignature, terms], [wrongVault, terms], [signed, { ...terms, closes_at: terms.closes_at - 1 }],
  ] as const) assert.equal((await post({ terms: publishedTerms, txHash: toHex(tx.hash()), envelope: tx.toXDR() })).status, 400);
  const journal = new Journal(path);
  try { assert.equal(journal.getTerms(commitment), undefined); } finally { journal.close(); }
});

test("confirmation indexes exactly one matching real XDR creation receipt", async t => {
  const tx = createEnvelope();
  let fixture = fixtureReceipt(createEnvelope(curator, vault, "Amm", 1n).toXDR());
  const url = await rpcServer(t, ({ method }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    assert.equal(method, "getTransaction");
    return fixture;
  });
  await isolatedJournal(t, url);
  const body = { terms, txHash: toHex(tx.hash()) };
  assert.equal((await post(body)).status, 400);
  fixture = fixtureReceipt(tx.toXDR(), StrKey.encodeContract(Buffer.alloc(32, 4)));
  assert.equal((await post(body)).status, 400);
  fixture = fixtureReceipt(tx.toXDR());
  const response = await post(body);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: "7", relayed: false });
  assert.equal((await post(body)).status, 200);
  const catalog = await GET();
  assert.equal(catalog.headers.get("cache-control"), "public, s-maxage=30, stale-while-revalidate=300");
  const rows = await catalog.json();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].terms, terms);
});

test("a replayed confirmation relays terms without another RPC read or write", async t => {
  const tx = createEnvelope();
  let reads = 0;
  const url = await rpcServer(t, ({ method }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    assert.equal(method, "getTransaction");
    reads += 1;
    return fixtureReceipt(tx.toXDR());
  });
  const path = await isolatedJournal(t, url);
  const dispatches = await githubRelay(t);
  const body = { terms, txHash: toHex(tx.hash()) };
  const first = await post(body);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { id: "7", relayed: true });
  const replay = await post(body);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { id: "7", relayed: true });
  assert.equal(reads, 1);
  assert.equal(dispatches.length, 2);
  assert.ok(dispatches.every(dispatch => dispatch.body.event_type === "market-terms"
    && dispatch.body.client_payload?.termsHash === commitment
    && dispatch.body.client_payload?.terms === canonicalTerms(terms)));
  const journal = new Journal(path);
  try {
    assert.equal(journal.markets().length, 1);
    assert.equal(journal.getTerms(commitment), canonicalTerms(terms));
  } finally { journal.close(); }
});

test("the publication endpoint rejects and cancels an oversized streamed body immediately", async t => {
  await isolatedJournal(t);
  let canceled = false;
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) { sent = true; controller.enqueue(new Uint8Array(150_000)); }
      else controller.close();
    },
    cancel() { canceled = true; },
  });
  const options = { method: "POST", body, duplex: "half" };
  const response = await POST(new Request("http://localhost/api/markets", options));
  assert.equal(response.status, 413);
  assert.ok(canceled);
});

test("Stellar submission stays pending if the RPC returns an unrelated success receipt", async t => {
  const transaction = createEnvelope();
  const other = createEnvelope(curator, vault, "Amm", 1n);
  const endpoint = await rpcServer(t, ({ method }) => {
    if (method === "sendTransaction") return { status: "PENDING", hash: toHex(transaction.hash()), latestLedger: 100 };
    assert.equal(method, "getTransaction");
    return fixtureReceipt(other.toXDR());
  });
  await assert.rejects(submitStellar(newStellarRpc(endpoint), transaction), /Confirmation is pending/);
});
