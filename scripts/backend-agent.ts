#!/usr/bin/env node

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  Account, Address, Contract, Keypair, Networks, StrKey, TransactionBuilder, xdr,
} from "@stellar/stellar-sdk";
import { canonicalTerms, hashTerms, type MarketTerms } from "../src/lib/terms.ts";
import { bytes32, i128, toHex, u64, variant } from "../src/lib/stellar.ts";
import { Journal } from "../src/server/journal.ts";

const port = Number(process.env.BACKEND_AGENT_PORT || 3221);
const baseURL = process.env.BACKEND_AGENT_BASE_URL || `http://127.0.0.1:${port}`;
const artifactDir = path.resolve("artifacts");
const startedAt = new Date();
const curator = Keypair.random();
const vault = StrKey.encodeContract(Buffer.alloc(32, 9));
const otherVault = StrKey.encodeContract(Buffer.alloc(32, 4));
const githubToken = "backend-agent-github-token";
const curatorSecret = "backend-agent-curator-secret";
const telegramToken = "backend-agent-telegram-token";
const evmKey = "backend-agent-evm-key";
const genlayerKey = "backend-agent-genlayer-key";

type Severity = "high" | "medium" | "low" | "observation";
type Finding = { severity: Severity; scenario: string; title: string; detail: string };
type Step = { scenario: string; action: string; status: "pass" | "fail"; detail: string; ms: number };
type ApiResult = { status: number; headers: Headers; text: string; json: unknown };
type DbStats = { terms: number; markets: number; withdrawals: number; bytes: number };

const findings: Finding[] = [];
const steps: Step[] = [];
const responses: string[] = [];
const serverLog: string[] = [];
const githubDispatches: { authorization: string; body: string }[] = [];
const rpcCalls: string[] = [];
const circleHits: Record<number, number> = { 3: 0, 6: 0 };
const receipts = new Map<string, unknown>();
let rpcDown = false;
let rpcDelayMs = 0;
let githubStatus = 204;
let circleSchedules = new Map<number, { status: number; body: unknown }>();
let databasePath = "";
let databaseStats: DbStats | undefined;

function addFinding(severity: Severity, scenario: string, title: string, detail: string) {
  findings.push({ severity, scenario, title, detail });
}

function probe(scenario: string, title: string, condition: boolean, detail: string, severity: Severity = "medium") {
  steps.push({ scenario, action: title, status: condition ? "pass" : "fail", detail: condition ? "Expected behavior observed." : detail, ms: 0 });
  console.log(`${condition ? "PASS" : "FAIL"} ${scenario}: ${title}${condition ? "" : " — " + detail}`);
  if (!condition) addFinding(severity, scenario, title, detail);
  return condition;
}

type GithubEvent = { authorization: string; event_type?: string; client_payload?: Record<string, unknown> };

function githubEvents(eventType: string): GithubEvent[] {
  return githubDispatches.flatMap((entry) => {
    try {
      const parsed = JSON.parse(entry.body) as { event_type?: string; client_payload?: Record<string, unknown> };
      return parsed.event_type === eventType ? [{ authorization: entry.authorization, ...parsed }] : [];
    } catch { return []; }
  });
}

async function note(scenario: string, action: string, fn: () => Promise<string | void>) {
  const start = Date.now();
  try {
    const detail = await fn();
    steps.push({ scenario, action, status: "pass", detail: detail || "", ms: Date.now() - start });
    console.log(`PASS ${scenario}: ${action}`);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    steps.push({ scenario, action, status: "fail", detail, ms: Date.now() - start });
    addFinding("high", scenario, action, detail);
    console.log(`FAIL ${scenario}: ${action} — ${detail}`);
    return false;
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) return [];
  return value;
}

async function api(route: string, init: RequestInit = {}): Promise<ApiResult> {
  const response = await fetch(baseURL + route, { ...init, signal: AbortSignal.timeout(20_000) });
  const text = await response.text();
  responses.push(text);
  let json: unknown;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: response.status, headers: response.headers, text, json };
}

async function postJson(route: string, body: unknown) {
  return api(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse, body: string) => Promise<void> | void) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    try { await handler(request, response, body); }
    catch (error) {
      response.statusCode = 500;
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("Fixture server did not bind a TCP port.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

function map(fields: Record<string, xdr.ScVal>) {
  return xdr.ScVal.scvMap(Object.entries(fields).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
}

function receipt(envelope: string, terms: MarketTerms, termsHash: string, marketId: bigint, emitter = vault) {
  const data = map({
    closes_at: u64(terms.closes_at),
    creator: Address.fromString(curator.publicKey()).toScVal(),
    kind: variant("Pooled"),
    resolve_by: u64(terms.resolve_by),
    resolves_at: u64(terms.resolves_at),
    terms_hash: bytes32(termsHash),
  });
  const ext = xdr.ExtensionPoint.v0();
  const event = new xdr.ContractEvent({
    ext,
    type: xdr.ContractEventType.contract,
    contractId: new xdr.ContractId(StrKey.decodeContract(emitter)),
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("mkt_new"), u64(marketId)], data })),
  });
  const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({
    ext, txChangesBefore: [], txChangesAfter: [], sorobanMeta: null, events: [], diagnosticEvents: [],
    operations: [new xdr.OperationMetaV2({ ext, changes: [], events: [event] })],
  }));
  return {
    status: "SUCCESS",
    latestLedger: 100,
    latestLedgerCloseTime: String(Math.floor(Date.now() / 1000)),
    oldestLedger: 1,
    oldestLedgerCloseTime: String(Math.floor(Date.now() / 1000) - 86_400),
    ledger: 100,
    createdAt: Math.floor(Date.now() / 1000) - 10,
    applicationOrder: 1,
    feeBump: false,
    envelopeXdr: envelope,
    resultMetaXdr: meta.toXdr("base64"),
    resultXdr: new xdr.TransactionResult({
      feeCharged: 100n,
      result: xdr.TransactionResultResult.txSuccess([]),
      ext: xdr.TransactionResultExt.v0(),
    }).toXdr("base64"),
  };
}

async function createEnvelope(terms: MarketTerms, contract = vault, kind = "Pooled", seed = 0n) {
  const termsHash = await hashTerms(terms);
  const transaction = new TransactionBuilder(
    new Account(curator.publicKey(), "5"),
    { fee: "100", networkPassphrase: Networks.TESTNET },
  ).addOperation(new Contract(contract).call("create_market", bytes32(termsHash), u64(terms.closes_at), u64(terms.resolves_at),
    u64(terms.resolve_by), variant(kind), i128(seed))).setTimeout(180).build();
  transaction.sign(curator);
  return { transaction, termsHash, txHash: toHex(transaction.hash())!, envelope: transaction.toXDR() };
}

function terms(question: string, eventId: string): MarketTerms {
  const now = Math.floor(Date.now() / 1000);
  return {
    version: 1,
    question,
    source_kind: "official",
    source_url: "https://example.org/" + eventId,
    source_event_id: eventId,
    resolution_rule: "Use the final published result for this event ID.",
    void_rule: "Refund if the publisher cancels the event.",
    closes_at: now + 3_600,
    resolves_at: now + 7_200,
    resolve_by: now + 86_400,
  };
}

async function seedJournal(path: string) {
  const seededA = terms("Will the backend agent see a seeded market?", "seed-a");
  const seededB = terms("Will the second seeded market survive?", "seed-b");
  const hashA = await hashTerms(seededA);
  const hashB = await hashTerms(seededB);
  const ownerA = Keypair.random().publicKey();
  const ownerB = Keypair.random().publicKey();
  const smartOwner = StrKey.encodeContract(Buffer.alloc(32, 8));
  const journal = new Journal(path);
  try {
    journal.bindVault(vault);
    journal.putTerms(hashA, canonicalTerms(seededA));
    journal.putTerms(hashB, canonicalTerms(seededB));
    journal.ingest([
      { kind: "market", data: { id: "9001", creator: curator.publicKey(), kind: "Pooled", termsHash: hashA,
        closesAt: seededA.closes_at, resolvesAt: seededA.resolves_at, resolveBy: seededA.resolve_by,
        sourceTxHash: "a1".repeat(32) } },
      { kind: "market", data: { id: "9002", creator: curator.publicKey(), kind: "Pooled", termsHash: hashB,
        closesAt: seededB.closes_at, resolvesAt: seededB.resolves_at, resolveBy: seededB.resolve_by,
        sourceTxHash: "a2".repeat(32) } },
      { kind: "market", data: { id: "9100", creator: curator.publicKey(), kind: "Pooled", termsHash: "ff".repeat(32),
        closesAt: seededA.closes_at, resolvesAt: seededA.resolves_at, resolveBy: seededA.resolve_by,
        sourceTxHash: "a3".repeat(32) } },
      { kind: "withdrawal", data: { id: "w1", owner: ownerA, amount: "10000000", destinationDomain: 6,
        recipient: "0x" + "11".repeat(32), maxFee: "0", sourceTxHash: "b1".repeat(32) } },
      { kind: "withdrawal", data: { id: "w2", owner: ownerB, amount: "20000000", destinationDomain: 6,
        recipient: "0x" + "22".repeat(32), maxFee: "0", sourceTxHash: "b2".repeat(32) } },
      { kind: "withdrawal", data: { id: "w3", owner: smartOwner, amount: "30000000", destinationDomain: 6,
        recipient: "0x" + "33".repeat(32), maxFee: "0", sourceTxHash: "b3".repeat(32) } },
    ], { ledger: 123 });
  } finally {
    journal.close();
  }
  return { seededA, seededB, hashA, hashB, ownerA, ownerB, smartOwner };
}

async function startApp(path: string, rpcUrl: string, circleUrl: string, githubUrl: string) {
  try {
    const response = await fetch(baseURL + "/api/config", { signal: AbortSignal.timeout(800) });
    if (response.ok) return undefined;
  } catch {}
  const child: ChildProcess = spawn("npm", ["run", "dev", "--", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      CI: "1",
      NEXT_TELEMETRY_DISABLED: "1",
      APP_DB_PATH: path,
      NEXT_PUBLIC_STELLAR_VAULT: vault,
      NEXT_PUBLIC_CURATOR_ADDRESS: curator.publicKey(),
      NEXT_PUBLIC_RELAYER_ADDRESS: "",
      NEXT_PUBLIC_STELLAR_RPC_URL: rpcUrl,
      STELLAR_RPC_URL: rpcUrl,
      NEXT_PUBLIC_SMART_ACCOUNTS: "false",
      GENLAYER_NETWORK: "studio-dev",
      GENLAYER_RPC_URL: "",
      GENLAYER_CONTRACT_ADDRESS: "",
      GENLAYER_SIGNER_KEY: genlayerKey,
      GITHUB_DISPATCH_TOKEN: githubToken,
      GITHUB_REPOSITORY: "verdict-labs/markets",
      GITHUB_API_URL: githubUrl,
      STELLAR_CURATOR_SECRET: curatorSecret,
      STELLAR_RELAYER_SECRET: "",
      TELEGRAM_BOT_TOKEN: telegramToken,
      CCTP_EVM_RELAYER_KEY: evmKey,
      CIRCLE_FEE_BASE_URL: circleUrl,
      MONGODB_URI: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  child.stdout?.on("data", chunk => { serverLog.push(String(chunk)); if (serverLog.length > 5_000) serverLog.splice(0, 1_000); });
  child.stderr?.on("data", chunk => { serverLog.push(String(chunk)); if (serverLog.length > 5_000) serverLog.splice(0, 1_000); });
  child.once("exit", code => { if (code && code !== 0) serverLog.push(`Server exited with ${code}.\n`); });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseURL + "/api/config", { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return child;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Local server did not become ready at ${baseURL}.`);
}

async function stopApp(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {}
  await Promise.race([
    new Promise<void>(resolve => child.once("exit", () => resolve())),
    new Promise<void>(resolve => setTimeout(resolve, 2_000)),
  ]);
  if (child.exitCode === null) {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {}
  }
}

function markdown() {
  const passed = steps.filter(step => step.status === "pass").length;
  const failed = steps.filter(step => step.status === "fail").length;
  const lines = [
    "# Verdict backend agent report",
    "",
    `Generated: ${startedAt.toISOString()}`,
    `Target: ${baseURL}`,
    "",
    "## Summary",
    "",
    `- Steps: **${steps.length}** (${passed} passed, ${failed} failed)`,
    `- Findings: **${findings.length}**`,
    databaseStats ? `- Journal: ${databaseStats.terms} terms, ${databaseStats.markets} markets, ${databaseStats.withdrawals} withdrawals, ${databaseStats.bytes} bytes` : "",
    "",
  ].filter(Boolean);
  if (findings.length) {
    lines.push("| Severity | Scenario | Finding | Detail |", "| --- | --- | --- | --- |");
    for (const finding of findings) {
      lines.push(`| ${finding.severity} | ${finding.scenario} | ${finding.title.replaceAll("|", "\\|")} | ${finding.detail.replaceAll("|", "\\|").replaceAll("\n", "<br>")} |`);
    }
    lines.push("");
  }
  const scenarios = [...new Set(steps.map(step => step.scenario))];
  for (const scenario of scenarios) {
    lines.push(`## ${scenario}`, "");
    for (const step of steps.filter(step => step.scenario === scenario)) {
      lines.push(`- ${step.status === "pass" ? "PASS" : "FAIL"} — ${step.action}${step.detail ? `: ${step.detail}` : ""}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function writeReports() {
  await mkdir(artifactDir, { recursive: true });
  await writeFile(path.join(artifactDir, "backend-agent-report.json"), JSON.stringify({
    generatedAt: startedAt.toISOString(), target: baseURL, steps, findings, databaseStats,
    rpcCalls: rpcCalls.length, githubDispatches: githubDispatches.length, circleHits,
  }, null, 2));
  await writeFile(path.join(artifactDir, "backend-agent-report.md"), markdown());
  await writeFile(path.join(artifactDir, "backend-agent-server.log"), serverLog.join(""));
}

async function main() {
  const directory = await mkdtemp(path.join(tmpdir(), "verdict-backend-agent-"));
  databasePath = path.join(directory, "markets.sqlite");
  await mkdir(artifactDir, { recursive: true });

  const rpc = await listen((request, response, body) => {
    const call = JSON.parse(body) as { id: number; method: string; params?: Record<string, unknown> };
    rpcCalls.push(call.method);
    if (rpcDown) { response.statusCode = 503; response.end("fixture rpc unavailable"); return; }
    const reply = (result: unknown) => {
      setTimeout(() => json(response, 200, { jsonrpc: "2.0", id: call.id, result }), rpcDelayMs);
    };
    switch (call.method) {
      case "getNetwork": return reply({ passphrase: Networks.TESTNET });
      case "getTransaction": {
        const hash = String(call.params?.hash ?? "");
        const found = receipts.get(hash);
        return reply(found ?? {
          status: "NOT_FOUND", latestLedger: 100, latestLedgerCloseTime: String(Math.floor(Date.now() / 1000)),
          oldestLedger: 1, oldestLedgerCloseTime: String(Math.floor(Date.now() / 1000) - 86_400),
        });
      }
      case "getHealth": return reply({ status: "healthy", latestLedger: 100, oldestLedger: 1,
        latestLedgerCloseTime: String(Math.floor(Date.now() / 1000)) });
      case "getLatestLedger": return reply({ id: "fixture", protocolVersion: 22, sequence: 100,
        closeTime: Math.floor(Date.now() / 1000) });
      default: return json(response, 200, { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: "Method not found" } });
    }
  });

  const circle = await listen((request, response) => {
    const match = /^\/v2\/burn\/USDC\/fees\/27\/(3|6)$/.exec(request.url ?? "");
    if (!match) { response.statusCode = 404; response.end(); return; }
    const domain = Number(match[1]);
    circleHits[domain] = (circleHits[domain] ?? 0) + 1;
    const schedule = circleSchedules.get(domain) ?? { status: 200, body: [{ finalityThreshold: 2000, minimumFee: "1" }] };
    json(response, schedule.status, schedule.body);
  });

  const github = await listen((request, response, body) => {
    if (request.method !== "POST" || !/^\/repos\/[^/]+\/[^/]+\/dispatches$/.test(request.url ?? "")) {
      response.statusCode = 404; response.end(); return;
    }
    if (githubStatus >= 200 && githubStatus < 300) {
      githubDispatches.push({ authorization: String(request.headers.authorization ?? ""), body });
    }
    response.statusCode = githubStatus;
    response.end();
  });

  const seeded = await seedJournal(databasePath);
  const app = await startApp(databasePath, rpc.url, circle.url, github.url);
  try {
    const config = await api("/api/config");
    probe("config", "Configuration endpoint returns public deployment data", config.status === 200
      && record(config.json, "config").vault === vault && record(config.json, "config").curator === curator.publicKey(),
    `status=${config.status} body=${config.text.slice(0, 220)}`, "high");
    probe("config", "Configuration endpoint does not expose server secrets", !config.text.includes(githubToken)
      && !config.text.includes(curatorSecret) && !config.text.includes(telegramToken),
    "The public config response contained planted server-only credentials.", "high");

    const catalog = await api("/api/markets");
    const rows = array(catalog.json, "market catalog").map(row => record(row, "market"));
    const ids = rows.map(row => String(row.id)).sort();
    probe("markets", "Catalog lists every market with published terms", catalog.status === 200
      && ids.includes("9001") && ids.includes("9002"), `status=${catalog.status} ids=${ids.join(",")}`, "high");
    probe("markets", "Catalog hides a market whose terms are missing", !ids.includes("9100"),
      "A market without stored terms was exposed instead of being skipped.", "medium");
    probe("markets", "Catalog strips worker-only progress fields", rows.every(row =>
      !("attempt" in row) && !("resolution" in row) && !("settlement" in row) && !("voided" in row) && !("retryAt" in row)),
    "The public catalog leaked internal worker progress.", "medium");
    probe("markets", "Catalog exposes the exact published terms", rows.filter(row => row.id === "9001")
      .every(row => record(row.terms, "terms").question === seeded.seededA.question),
    "Stored terms did not round-trip through the public catalog.", "high");

    const stageTerms = terms("Will a signed staging request persist?", "stage-signed");
    const stage = await createEnvelope(stageTerms);
    const staged = await postJson("/api/markets", { terms: stageTerms, txHash: stage.txHash, envelope: stage.envelope, staged: true });
    probe("publication", "A curator-signed envelope can stage terms", staged.status === 202
      && record(staged.json, "staged response").staged === true, `status=${staged.status} body=${staged.text}`, "high");
    const stagedRelay = githubEvents("market-terms").at(-1);
    probe("publication", "Staging relays canonical terms to the settlement worker", record(staged.json, "staged response").relayed === true
      && stagedRelay?.client_payload?.termsHash === stage.termsHash
      && stagedRelay?.client_payload?.terms === canonicalTerms(stageTerms),
    `body=${staged.text} relay=${JSON.stringify(stagedRelay?.client_payload)}`, "high");
    {
      const journal = new Journal(databasePath);
      try {
        probe("publication", "Signed staging is durable before broadcast", journal.getTerms(stage.termsHash) !== undefined,
          "The signed terms were not found in the journal.", "high");
      } finally { journal.close(); }
    }

    const unsignedTerms = terms("Will an unsigned staging request be rejected?", "stage-unsigned");
    const unsignedHash = await hashTerms(unsignedTerms);
    const unsigned = await postJson("/api/markets", { terms: unsignedTerms, txHash: "ab".repeat(32), staged: true });
    probe("publication", "Staging without a curator approval is rejected", unsigned.status === 400,
      `status=${unsigned.status} body=${unsigned.text}`, "high");
    {
      const journal = new Journal(databasePath);
      try {
        probe("publication", "Rejected staging cannot grow the terms journal", journal.getTerms(unsignedHash) === undefined,
          "An unsigned request inserted terms into the journal.", "high");
      } finally { journal.close(); }
    }

    const tampered = await createEnvelope(terms("A different signed market", "stage-tampered"));
    const tamperedResponse = await postJson("/api/markets", { terms: stageTerms, txHash: tampered.txHash, envelope: tampered.envelope, staged: true });
    probe("publication", "A signed approval for different terms is rejected", tamperedResponse.status === 400,
      `status=${tamperedResponse.status} body=${tamperedResponse.text}`, "high");
    const malformed = await api("/api/markets", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    probe("publication", "Malformed publication JSON returns a safe 400", malformed.status === 400
      && !malformed.text.includes("SyntaxError"), `status=${malformed.status} body=${malformed.text.slice(0, 200)}`, "medium");
    const oversized = await api("/api/markets", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ terms: stageTerms, txHash: stage.txHash, envelope: "x".repeat(140_000) }) });
    probe("publication", "Oversized publication bodies are rejected before storage", oversized.status === 413,
      `status=${oversized.status} body=${oversized.text.slice(0, 200)}`, "high");
    const missing = await postJson("/api/markets", { terms: stageTerms, txHash: "cd".repeat(32) });
    probe("publication", "An unknown Stellar transaction is reported as pending", missing.status === 409,
      `status=${missing.status} body=${missing.text}`, "medium");

    const confirmedTerms = terms("Will the confirmed receipt index exactly once?", "confirm-once");
    const confirmed = await createEnvelope(confirmedTerms);
    receipts.set(confirmed.txHash, receipt(confirmed.envelope, confirmedTerms, confirmed.termsHash, 7001n));
    const confirmation = await postJson("/api/markets", { terms: confirmedTerms, txHash: confirmed.txHash });
    probe("confirmation", "A matching Stellar receipt publishes the market", confirmation.status === 200
      && record(confirmation.json, "confirmation").id === "7001", `status=${confirmation.status} body=${confirmation.text}`, "high");
    const confirmationRelay = githubEvents("market-terms").at(-1);
    probe("confirmation", "Confirmation relays canonical, hash-bound terms", record(confirmation.json, "confirmation").relayed === true
      && confirmationRelay?.client_payload?.termsHash === confirmed.termsHash
      && confirmationRelay?.client_payload?.terms === canonicalTerms(confirmedTerms),
    `body=${confirmation.text} relay=${JSON.stringify(confirmationRelay?.client_payload)}`, "high");
    const readsBeforeReplay = rpcCalls.filter(method => method === "getTransaction").length;
    const replay = await postJson("/api/markets", { terms: confirmedTerms, txHash: confirmed.txHash });
    const readsAfterReplay = rpcCalls.filter(method => method === "getTransaction").length;
    probe("confirmation", "Replaying a confirmed publication stays idempotent", replay.status === 200
      && record(replay.json, "replay").id === "7001", `status=${replay.status} body=${replay.text}`, "high");
    probe("confirmation", "Confirmed replay performs no additional Stellar RPC read", readsAfterReplay === readsBeforeReplay,
      `before=${readsBeforeReplay} after=${readsAfterReplay}`, "high");
    probe("confirmation", "Confirmed replay still relays terms for a fresh worker journal", record(replay.json, "replay").relayed === true
      && githubEvents("market-terms").at(-1)?.client_payload?.termsHash === confirmed.termsHash,
    `status=${replay.status} body=${replay.text}`, "medium");

    const wrongTerms = terms("Will a mismatched receipt be rejected?", "confirm-wrong");
    const wrong = await createEnvelope(wrongTerms);
    receipts.set(wrong.txHash, receipt(wrong.envelope, wrongTerms, wrong.termsHash, 7002n, otherVault));
    const wrongVault = await postJson("/api/markets", { terms: wrongTerms, txHash: wrong.txHash });
    probe("confirmation", "A receipt from another vault cannot publish a market", wrongVault.status === 400,
      `status=${wrongVault.status} body=${wrongVault.text}`, "high");

    const mismatched = await createEnvelope(terms("Receipt has different terms", "confirm-mismatch"));
    receipts.set(mismatched.txHash, receipt(mismatched.envelope, terms("Other terms entirely", "other"), await hashTerms(terms("Other terms entirely", "other")), 7003n));
    const mismatch = await postJson("/api/markets", { terms: terms("Receipt has different terms", "confirm-mismatch"), txHash: mismatched.txHash });
    probe("confirmation", "A receipt that does not bind the submitted terms is rejected", mismatch.status === 400,
      `status=${mismatch.status} body=${mismatch.text}`, "high");

    rpcDown = true;
    const down = await postJson("/api/markets", { terms: confirmedTerms, txHash: "ef".repeat(32) });
    rpcDown = false;
    probe("confirmation", "An unavailable RPC is reported without leaking internals", down.status === 503
      && !down.text.includes("fixture rpc unavailable"), `status=${down.status} body=${down.text}`, "high");

    rpcDelayMs = 350;
    const burst = await Promise.all(Array.from({ length: 10 }, () => postJson("/api/markets", { terms: confirmedTerms, txHash: "34".repeat(32) })));
    rpcDelayMs = 0;
    const limited = burst.filter(result => result.status === 429).length;
    probe("confirmation", "Concurrent Stellar confirmations respect the in-flight cap", limited >= 1
      && burst.some(result => result.status === 409) && !burst.some(result => result.status === 200),
    burst.map(result => result.status).join(","), "medium");

    const ownerHistory = await api("/api/withdrawals?owner=" + encodeURIComponent(seeded.ownerA));
    const ownerRows = array(ownerHistory.json, "owner withdrawals").map(row => record(row, "withdrawal"));
    probe("withdrawals", "Withdrawal history is scoped to the requested owner", ownerHistory.status === 200
      && ownerRows.length === 1 && ownerRows.every(row => row.owner === seeded.ownerA),
    `status=${ownerHistory.status} body=${ownerHistory.text}`, "high");
    const smartHistory = await api("/api/withdrawals?owner=" + encodeURIComponent(seeded.smartOwner));
    const smartRows = array(smartHistory.json, "smart withdrawals").map(row => record(row, "withdrawal"));
    probe("withdrawals", "Passkey smart-account owners can read their withdrawals", smartHistory.status === 200
      && smartRows.length === 1 && smartRows[0].owner === seeded.smartOwner,
    `status=${smartHistory.status} body=${smartHistory.text}`, "high");
    const injected = await api("/api/withdrawals?owner=" + encodeURIComponent("' OR 1=1 --"));
    probe("withdrawals", "Malformed owner filters are rejected instead of queried", injected.status === 400,
      `status=${injected.status} body=${injected.text}`, "high");

    const importCases = [
      ["/api/imports?source=other", 400],
      ["/api/imports?source=polymarket", 400],
      ["/api/imports?source=polymarket&version=v3", 400],
      ["/api/imports?source=polymarket&id=0", 400],
      ["/api/imports?source=polymarket&id=..%2F..%2Fetc", 400],
      ["/api/imports?source=kalshi&id=lowercase", 400],
      ["/api/imports?source=kalshi&id=http%3A%2F%2F127.0.0.1", 400],
      ["/api/imports?source=kalshi&id=" + "A".repeat(200), 400],
    ] as const;
    for (const [route, status] of importCases) {
      const result = await api(route);
      probe("imports", `Import validation rejects ${route}`, result.status === status && !result.text.includes("SyntaxError"),
        `status=${result.status} body=${result.text.slice(0, 200)}`, "medium");
    }

    const feeCases = [
      ["/api/payout-fee", 400],
      ["/api/payout-fee?destination=999", 400],
      ["/api/payout-fee?destination=6&destination=6", 400],
      ["/api/payout-fee?destination=abc", 400],
    ] as const;
    for (const [route, status] of feeCases) {
      const result = await api(route);
      probe("payout-fee", `Fee validation rejects ${route}`, result.status === status,
        `status=${result.status} body=${result.text.slice(0, 160)}`, "medium");
    }
    circleSchedules.set(3, { status: 200, body: [{ finalityThreshold: 2000, minimumFee: "not-a-fee" }] });
    const invalidFee = await api("/api/payout-fee?destination=3");
    probe("payout-fee", "An invalid Circle fee is converted to a generic 503", invalidFee.status === 503
      && !invalidFee.text.includes("not-a-fee"), `status=${invalidFee.status} body=${invalidFee.text}`, "medium");
    circleSchedules.set(3, { status: 200, body: [
      { finalityThreshold: 2000, minimumFee: "1" }, { finalityThreshold: 2000, minimumFee: "2" },
    ] });
    const ambiguousFee = await api("/api/payout-fee?destination=3");
    probe("payout-fee", "Ambiguous Circle fee schedules are rejected", ambiguousFee.status === 503,
      `status=${ambiguousFee.status} body=${ambiguousFee.text}`, "medium");
    circleSchedules.set(3, { status: 500, body: { error: "internal upstream detail" } });
    const failedFee = await api("/api/payout-fee?destination=3");
    probe("payout-fee", "Upstream fee failures do not leak provider details", failedFee.status === 503
      && !failedFee.text.includes("internal upstream detail"), `status=${failedFee.status} body=${failedFee.text}`, "medium");
    circleSchedules.set(3, { status: 200, body: [{ finalityThreshold: 2000, minimumFee: "1" }] });
    const goodFee = await api("/api/payout-fee?destination=3");
    probe("payout-fee", "A standard Circle fee is returned as basis points", goodFee.status === 200
      && record(goodFee.json, "fee").basisPoints === "1", `status=${goodFee.status} body=${goodFee.text}`, "high");
    const beforeCache = circleHits[3];
    const cachedFee = await api("/api/payout-fee?destination=3");
    probe("payout-fee", "Successful fee lookups are cached", cachedFee.status === 200 && circleHits[3] === beforeCache,
      `status=${cachedFee.status} hits=${circleHits[3]}`, "low");
    circleSchedules.set(6, { status: 200, body: [{ finalityThreshold: 2000, minimumFee: "0.5" }] });
    const baseFee = await api("/api/payout-fee?destination=6");
    probe("payout-fee", "The second configured CCTP route resolves its own fee", baseFee.status === 200
      && record(baseFee.json, "fee").basisPoints === "0.5", `status=${baseFee.status} body=${baseFee.text}`, "high");

    const badWake = await api("/api/wake", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    probe("wake", "Malformed wake bodies are rejected", badWake.status === 400, `status=${badWake.status} body=${badWake.text}`, "low");
    const hugeWake = await api("/api/wake", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "x".repeat(3_000) }) });
    probe("wake", "Oversized wake bodies are rejected", hugeWake.status === 413, `status=${hugeWake.status} body=${hugeWake.text}`, "low");
    const firstWake = await api("/api/wake", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.1" },
      body: JSON.stringify({ reason: "deposit confirmed " + "x".repeat(300) }) });
    const wakeDispatches = () => githubEvents("worker-wake");
    probe("wake", "A configured wake dispatches one GitHub event", firstWake.status === 202
      && record(firstWake.json, "wake").queued === true && wakeDispatches().length === 1,
    `status=${firstWake.status} body=${firstWake.text} dispatches=${wakeDispatches().length}`, "high");
    githubStatus = 502;
    const failedWake = await api("/api/wake", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.99" },
      body: JSON.stringify({ reason: "upstream failure" }) });
    githubStatus = 204;
    probe("wake", "A failed GitHub dispatch releases its budget and hides provider details", failedWake.status === 202
      && record(failedWake.json, "failed wake").reason === "dispatch-unavailable"
      && !failedWake.text.includes("502") && wakeDispatches().length === 1,
    `status=${failedWake.status} body=${failedWake.text} dispatches=${wakeDispatches().length}`, "high");
    const duplicateWake = await api("/api/wake", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.1" },
      body: JSON.stringify({ reason: "duplicate" }) });
    probe("wake", "A duplicate wake is coalesced without another dispatch", duplicateWake.status === 202
      && wakeDispatches().length === 1, `status=${duplicateWake.status} body=${duplicateWake.text} dispatches=${wakeDispatches().length}`, "medium");
    const dispatchBody = wakeDispatches()[0];
    probe("wake", "Wake dispatch bounds the caller-supplied reason", typeof dispatchBody?.client_payload?.reason === "string"
      && dispatchBody.client_payload.reason.length <= 120, String(dispatchBody?.client_payload?.reason).slice(0, 160), "low");
    probe("wake", "The GitHub token is sent as authorization and never echoed", dispatchBody?.authorization === "Bearer " + githubToken
      && !firstWake.text.includes(githubToken), String(dispatchBody?.authorization).slice(0, 24), "high");
    const parallelWake = await Promise.all(Array.from({ length: 12 }, (_, i) => api("/api/wake", {
      method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "198.51.100." + i },
      body: JSON.stringify({ reason: "parallel " + i }),
    })));
    probe("wake", "Parallel requests reserve only the remaining global dispatch budget", wakeDispatches().length === 8
      && parallelWake.filter(result => result.status === 202).length === 7
      && parallelWake.filter(result => result.status === 429).length === 5,
    `statuses=${parallelWake.map(result => result.status).join(",")} dispatches=${wakeDispatches().length}`, "high");
    const overBudget = await api("/api/wake", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "192.0.2.200" },
      body: JSON.stringify({ reason: "over budget" }) });
    probe("wake", "Rotating spoofed forwarding headers cannot exceed the global budget", overBudget.status === 429
      && wakeDispatches().length === 8, `status=${overBudget.status} dispatches=${wakeDispatches().length}`, "high");
    probe("wake", "Rate-limited wakes return a retry delay", /^\d+$/.test(overBudget.headers.get("Retry-After") ?? ""),
      `Retry-After=${overBudget.headers.get("Retry-After")}`, "medium");

    const cors = await api("/api/config", { headers: { Origin: "https://evil.example" } });
    probe("hardening", "APIs do not grant cross-origin reads by default", cors.headers.get("access-control-allow-origin") === null,
      String(cors.headers.get("access-control-allow-origin")), "medium");
    for (const [method, route] of [["POST", "/api/config"], ["GET", "/api/wake"], ["POST", "/api/withdrawals"]] as const) {
      const result = await api(route, { method });
      probe("hardening", `${method} ${route} is method-limited`, result.status === 405,
        `status=${result.status} body=${result.text.slice(0, 160)}`, "low");
    }

    const parallelCatalog = await Promise.all(Array.from({ length: 12 }, () => api("/api/markets")));
    probe("concurrency", "Parallel catalog reads stay healthy", parallelCatalog.every(result => result.status === 200),
      parallelCatalog.map(result => result.status).join(","), "medium");
    const parallelHistory = await Promise.all(Array.from({ length: 12 }, () =>
      api("/api/withdrawals?owner=" + encodeURIComponent(seeded.ownerB))));
    probe("concurrency", "Parallel owner-scoped history reads stay healthy", parallelHistory.every(result => result.status === 200
      && array(result.json, "history").length === 1), parallelHistory.map(result => result.status).join(","), "medium");
    const parallelUnsigned = await Promise.all(Array.from({ length: 12 }, () =>
      postJson("/api/markets", { terms: unsignedTerms, txHash: "ab".repeat(32), staged: true })));
    probe("concurrency", "Parallel unsigned staging attempts remain rejected", parallelUnsigned.every(result => result.status === 400),
      parallelUnsigned.map(result => result.status).join(","), "high");

    const leaked = responses.filter(text => text.includes(githubToken) || text.includes(curatorSecret)
      || text.includes(telegramToken) || text.includes(evmKey) || text.includes(genlayerKey) || text.includes(databasePath)
      || /node_modules|SQLITE_|SELECT \*|BEGIN IMMEDIATE/.test(text) || /\n\s+at [^\n]+\(/.test(text));
    probe("hardening", "No response leaks credentials, storage paths, SQL, or stack frames", leaked.length === 0,
      leaked.slice(0, 2).map(text => text.slice(0, 500)).join("\n---\n"), "high");

    const finalCatalog = await api("/api/markets");
    const finalIds = array(finalCatalog.json, "final catalog").map(row => String(record(row, "market").id));
    probe("integrity", "Exactly one new market was indexed by confirmation", finalIds.includes("7001")
      && finalIds.filter(id => id === "7001").length === 1, finalIds.join(","), "high");
    const abuseTerms = await hashTerms(unsignedTerms);
    const journal = new Journal(databasePath);
    try {
      probe("integrity", "The rejected abuse request never entered the journal", journal.getTerms(abuseTerms) === undefined,
        "An unsigned term hash was persisted.", "high");
    } finally { journal.close(); }
  } finally {
    await stopApp(app);
    const db = new DatabaseSync(databasePath);
    try {
      const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
      databaseStats = { terms: count("terms"), markets: count("markets"), withdrawals: count("withdrawals"), bytes: 0 };
    } finally { db.close(); }
    databaseStats.bytes = await stat(databasePath).then(value => value.size).catch(() => 0);
    await writeReports();
    await rpc.close();
    await circle.close();
    await github.close();
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

await main().catch(async error => {
  console.error(error);
  await writeReports().catch(() => undefined);
  process.exitCode = 1;
});

const failed = steps.filter(step => step.status === "fail").length;
console.log(`Backend agent finished: ${steps.length} steps, ${failed} failed, ${findings.length} findings.`);
console.log(`Report: ${path.join(artifactDir, "backend-agent-report.md")}`);
if (failed > 0) process.exitCode = 1;
