import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { abi } from "genlayer-js";
import { studioDevnet, studionet, testnetBradbury } from "genlayer-js/chains";
import { encodeAbiParameters, encodeEventTopics, fromRlp, keccak256, parseAbiItem, parseTransaction, toHex, type Address, type Hex, type TransactionSerialized } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyFinalResolution } from "../../src/server/genlayer-proof";
import { GenLayer } from "../../src/server/genlayer";
import { rpcServer } from "./rpc-fixture";

const contract = `0x${"10".repeat(20)}` as Address;
const signer = `0x${"11".repeat(20)}`;
const binding = { marketKey: "stellar:contract:8", termsHash: "be".repeat(32), attemptId: "attempt-8", contract, signer };
const receipt = { state: "finalized", recipient: contract, sender: signer, succeeded: true };
const evidence = { status: "finalized", result: "no" };
const evidenceHash = createHash("sha256").update('{"result":"no","status":"finalized"}').digest("hex");
const resolution = { market_key: binding.marketKey, terms_hash: binding.termsHash, attempt_id: binding.attemptId, outcome: "NO", evidence, evidence_hash: evidenceHash };

test("settlement requires a successful finalized receipt and the exact latest-final attempt", () => {
  const verify = (value: unknown, proof = receipt) => verifyFinalResolution(proof, JSON.stringify(value), binding);
  assert.equal(verify(resolution)?.outcome, "NO");
  assert.throws(() => verify(resolution, { ...receipt, state: "decided" }), /finalized/i);
  assert.throws(() => verify(resolution, { ...receipt, succeeded: false }), /success/i);
  assert.throws(() => verify(resolution, { ...receipt, sender: contract }), /signer/i);
  assert.equal(verify({ ...resolution, attempt_id: "attempt-7" }), undefined);
  assert.throws(() => verify({ ...resolution, terms_hash: "ba".repeat(32) }), /terms/i);
  assert.throws(() => verify({ ...resolution, evidence: { result: "yes" } }), /evidence hash/i);
});

test("Bradbury signs before any broadcast and admits only the matching consensus transaction", async (t) => {
  const genesis = "0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4";
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const consensus = testnetBradbury.consensusMainContract!.address;
  const protocolId = `0x${"21".repeat(32)}` as Hex;
  const event = parseAbiItem("event NewTransaction(bytes32 indexed txId, address indexed recipient, address indexed activator)");
  const data = encodeEventTopics({ abi: [event], eventName: "NewTransaction", args: { txId: protocolId, recipient: contract, activator: account.address } });
  const broadcasts: string[] = [];
  let genesisHash = genesis;
  let status: string | null = null;
  let validEmitter = true;
  let confirmedNonce = "0x7";
  const endpoint = await rpcServer(t, ({ method, params }) => {
    switch (method) {
      case "eth_chainId": return "0x107d";
      case "eth_getBlockByNumber": return { hash: genesisHash, number: "0x0", timestamp: "0x0", transactions: [] };
      case "eth_call": return encodeAbiParameters([{ type: "uint256" }], [0n]);
      case "eth_blockNumber": return "0x5";
      case "eth_getTransactionCount": return confirmedNonce;
      case "eth_getTransactionByHash": return null;
      case "eth_estimateGas": return "0x186a0";
      case "eth_gasPrice": return "0xa";
      case "eth_sendRawTransaction": {
        const raw = params?.[0] as Hex;
        broadcasts.push(raw);
        return keccak256(raw);
      }
      case "eth_getTransactionReceipt": return status === null ? null : {
        transactionHash: params?.[0], to: consensus, from: account.address, status, blockNumber: "0x4",
        logs: [{ address: validEmitter ? consensus : account.address, data: "0x", topics: data }],
      };
      default: throw new Error(`Unexpected RPC ${method}`);
    }
  });
  const transport = new GenLayer("bradbury", endpoint, contract, key);
  const signed = await transport.prepareResolution(binding.marketKey, "{}", binding.termsHash, binding.attemptId);
  const envelope = parseTransaction(signed.raw as TransactionSerialized);
  assert.equal(envelope.chainId, testnetBradbury.id);
  assert.equal(envelope.to?.toLowerCase(), consensus.toLowerCase());
  assert.equal(envelope.nonce, 7);
  assert.deepEqual(broadcasts, []);
  await assert.rejects(transport.send({ ...signed, nonce: 8 }), /journal mismatch/i);
  await transport.send(signed);
  assert.deepEqual(broadcasts, [signed.raw]);
  assert.deepEqual(await transport.admission(signed), { state: "pending" });
  const repriced = await transport.recoverEnvelope(signed);
  assert.equal(repriced.state, "replacement");
  if (repriced.state !== "replacement") throw new Error("Expected a locally signed replacement");
  const updated = parseTransaction(repriced.transaction.raw as TransactionSerialized);
  assert.equal(updated.data, envelope.data);
  assert.equal(updated.nonce, envelope.nonce);
  assert.equal(updated.value, envelope.value);
  assert.ok((updated.gasPrice ?? 0n) > (envelope.gasPrice ?? 0n));
  assert.deepEqual(broadcasts, [signed.raw]);
  confirmedNonce = "0x8";
  assert.deepEqual(await transport.recoverEnvelope(signed), { state: "advanced" });
  status = "0x0";
  assert.deepEqual(await transport.admission(signed), { state: "failed" });
  status = "0x1";
  validEmitter = false;
  await assert.rejects(transport.admission(signed), /ambiguous/i);
  validEmitter = true;
  assert.deepEqual(await transport.admission(signed), { state: "admitted", protocolId: protocolId.slice(2) });
  genesisHash = protocolId;
  await assert.rejects(new GenLayer("bradbury", endpoint, contract, key).prepareResolution(binding.marketKey, "{}", binding.termsHash, binding.attemptId), /expected Bradbury/i);
});

test("GenLayer SDK reads latest-final consensus state only after successful finalized execution", async (t) => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const protocolId = "ab".repeat(32);
  let status = "ACCEPTED";
  let execution: string | undefined = "FINISHED_WITH_RETURN";
  let latest = resolution;
  let reads = 0;
  const endpoint = await rpcServer(t, ({ method, params }) => {
    if (method === "eth_chainId") return toHex(studionet.id);
    if (method === "eth_getTransactionByHash") {
      assert.equal(params?.[0], `0x${protocolId}`);
      return { status, to_address: contract, from_address: account.address, txExecutionResultName: execution };
    }
    if (method === "gen_call") {
      const call = params?.[0] as { to: Address; transaction_hash_variant: string };
      assert.equal(call.to.toLowerCase(), contract);
      assert.equal(call.transaction_hash_variant, "latest-final");
      reads += 1;
      return toHex(abi.calldata.encode(JSON.stringify(latest)));
    }
    throw new Error(`Unexpected RPC ${method}`);
  });
  const transport = new GenLayer("studionet", endpoint, contract, key);
  const load = () => transport.resolution(protocolId, binding.marketKey, binding.termsHash, binding.attemptId);
  assert.deepEqual(await load(), { state: "pending", canFinalize: false });
  assert.equal(reads, 0);
  status = "FINALIZED";
  execution = "FINISHED_WITH_ERROR";
  assert.deepEqual(await load(), { state: "reverted" });
  assert.equal(reads, 0);
  execution = "NOT_VOTED";
  assert.deepEqual(await load(), { state: "failed" });
  assert.equal(reads, 0);
  execution = undefined;
  assert.deepEqual(await load(), { state: "failed" });
  assert.equal(reads, 0);
  execution = "FINISHED_WITH_RETURN";
  latest = { ...resolution, attempt_id: "some-other-attempt" };
  assert.deepEqual(await load(), { state: "pending", canFinalize: false });
  latest = resolution;
  assert.deepEqual(await load(), { state: "finalized", outcome: "NO", evidence: '{"result":"no","status":"finalized"}', evidenceHash });
  assert.equal(reads, 2);
});

test("a fresh GenLayer attempt after journal loss needs its own finalized certification", async (t) => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const freshAttempt = "fresh-attempt";
  const protocolId = "ab".repeat(32);
  const attempts = new Map<string, typeof resolution>([[binding.attemptId, resolution]]);
  const requested: unknown[] = [];
  let status = "FINALIZED";
  const endpoint = await rpcServer(t, ({ method, params }) => {
    if (method === "eth_chainId") return toHex(studionet.id);
    if (method === "eth_getTransactionByHash") {
      assert.equal(params?.[0], `0x${protocolId}`);
      return { status, to_address: contract, from_address: account.address, txExecutionResultName: "FINISHED_WITH_RETURN" };
    }
    assert.equal(method, "gen_call");
    const call = params?.[0] as { data: Hex; transaction_hash_variant: string };
    assert.equal(call.transaction_hash_variant, "latest-final");
    const fields = fromRlp(call.data, "bytes");
    assert.ok(Array.isArray(fields) && fields[0] instanceof Uint8Array);
    const calldata = abi.calldata.decode(fields[0]);
    assert.ok(calldata instanceof Map);
    const getter = calldata.get("");
    const args = calldata.get("args");
    requested.push(getter);
    assert.ok(Array.isArray(args) && args[0] === binding.marketKey);
    if (getter === "get_attempt") assert.equal(args[1], freshAttempt);
    const saved = getter === "get_attempt" ? attempts.get(freshAttempt) : resolution;
    return toHex(abi.calldata.encode(saved ? JSON.stringify(saved) : ""));
  });
  const transport = new GenLayer("studionet", endpoint, contract, key, "attempt");
  const load = () => transport.resolution(protocolId, binding.marketKey, binding.termsHash, freshAttempt);
  assert.deepEqual(await load(), { state: "pending", canFinalize: false });
  attempts.set(freshAttempt, resolution);
  assert.deepEqual(await load(), { state: "pending", canFinalize: false });
  attempts.set(freshAttempt, { ...resolution, attempt_id: freshAttempt });
  status = "ACCEPTED";
  assert.deepEqual(await load(), { state: "pending", canFinalize: false });
  status = "FINALIZED";
  assert.deepEqual(await load(), { state: "finalized", outcome: "NO", evidence: '{"result":"no","status":"finalized"}', evidenceHash });
  assert.deepEqual(requested, ["get_attempt", "get_attempt", "get_attempt"]);
});

test("Studio Devnet binds admission to its envelope and signs a decision-bound finalization locally", async (t) => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const consensus = studioDevnet.consensusMainContract!.address;
  const envelopeHash = `0x${"fe".repeat(32)}`;
  let decisionActive = false;
  const endpoint = await rpcServer(t, ({ method, params }) => {
    switch (method) {
      case "eth_chainId": return toHex(studioDevnet.id);
      case "eth_getTransactionReceipt": return { transactionHash: envelopeHash, from: account.address, to: consensus, status: "0x1", logs: [] };
      case "gen_getTransactionLifecycle": {
        assert.deepEqual(params, [{ txId: envelopeHash }]);
        return { decisionActive, resolutionActionCode: 6, decisionId: "4", evaluatedAt: "17" };
      }
      case "eth_getTransactionCount": return "0x8";
      case "eth_estimateGas": return "0x186a0";
      case "eth_gasPrice": return "0xa";
      default: throw new Error(`Unexpected RPC ${method}`);
    }
  });
  const transport = new GenLayer("studio-dev", endpoint, contract, key);
  assert.deepEqual(await transport.admission({ hash: envelopeHash }), { state: "admitted", protocolId: envelopeHash.slice(2) });
  await assert.rejects(transport.prepareFinalization(envelopeHash), /no active decision/i);
  decisionActive = true;
  const signed = await transport.prepareFinalization(envelopeHash);
  const parsed = parseTransaction(signed.raw as TransactionSerialized);
  assert.equal(parsed.chainId, studioDevnet.id);
  assert.equal(parsed.to?.toLowerCase(), consensus.toLowerCase());
  assert.equal(parsed.nonce, 8);
  assert.equal(signed.hash, keccak256(signed.raw as Hex));
});
