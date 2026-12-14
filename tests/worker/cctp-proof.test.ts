import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, keccak256, parseAbi, parseTransaction, toHex, type Address, type Hex, type TransactionSerialized } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { EvmDestination, irisMessages } from "../../src/server/cctp";
import { destinationRoute, selectAttestation, transmitterAbi, verifyDestinationReceipt, type BurnCommitment } from "../../src/server/cctp-proof";
import { Journal, type WithdrawalData } from "../../src/server/journal";
import { PredictionWorker, type WorkerDependencies } from "../../src/server/worker";
import { rpcServer } from "./rpc-fixture";

const word = (byte: string): Hex => `0x${byte.repeat(32)}`;
const zeros = word("00");
const target = destinationRoute(6);
const recipient = `0x${"11".repeat(20)}` as Address;
const logTopics = (values: ReturnType<typeof encodeEventTopics>) => values.map((topic) => {
  if (typeof topic !== "string") throw new Error("Fixture must provide each indexed field");
  return topic;
});
const burn: BurnCommitment = {
  destinationDomain: 6, recipient: "00".repeat(12) + recipient.slice(2), amount: "10000010", maxFee: "10",
  stellarMessenger: word("aa"), stellarUsdc: word("bb"), vault: word("cc"),
};

function wire(complete: boolean, amount = 1_000_001, nonce = word("ab")) {
  const bytes = Buffer.alloc(376);
  const uint = (offset: number, value: number) => bytes.writeUInt32BE(value, offset);
  const data = (offset: number, value: string) => Buffer.from(value.replace(/^0x/, ""), "hex").copy(bytes, offset);
  uint(0, 1);
  uint(4, 27);
  uint(8, 6);
  data(12, complete ? nonce : zeros);
  data(44, burn.stellarMessenger);
  data(76, "00".repeat(12) + "8fe6b999dc680ccfdd5bf7eb0974218be2542daa");
  uint(140, 2000);
  uint(144, complete ? 2000 : 0);
  uint(148, 1);
  data(152, burn.stellarUsdc);
  data(184, burn.recipient);
  uint(244, amount);
  data(248, burn.vault);
  uint(308, 1);
  uint(340, complete ? 1 : 0);
  return `0x${bytes.toString("hex")}` as Hex;
}

const attestation = `0x${"90".repeat(65)}`;
const complete = { status: "complete", cctpVersion: 2, message: wire(true), attestation };

test("Iris must attest the unique exact source message and its authorized fee", () => {
  const result = selectAttestation(burn, [wire(false)], [complete]);
  assert.equal(result?.nonce, word("ab"));
  assert.equal(result?.netAmount, 1_000_000n);
  assert.equal(selectAttestation(burn, [wire(false)], [{ status: "pending_confirmations" }]), undefined);
  assert.throws(() => selectAttestation(burn, [wire(false)], [{ ...complete, message: wire(true, 1_000_002) }]), /match/i);
  assert.throws(() => selectAttestation(burn, [wire(false), wire(false)], [complete]), /unique/i);
});

function destinationLogs() {
  const transmitter = parseAbi([
    "event MessageReceived(address indexed caller,uint32 sourceDomain,bytes32 indexed nonce,bytes32 sender,uint32 indexed finalityThresholdExecuted,bytes messageBody)",
  ]);
  const erc20 = parseAbi(["event Transfer(address indexed from,address indexed to,uint256 value)"]);
  const received = {
    address: target.transmitter,
    topics: logTopics(encodeEventTopics({ abi: transmitter, eventName: "MessageReceived", args: { caller: recipient, nonce: word("ab"), finalityThresholdExecuted: 2000 } })),
    data: encodeAbiParameters([{ type: "uint32" }, { type: "bytes32" }, { type: "bytes" }], [27, burn.stellarMessenger, `0x${wire(true).slice(298)}`]),
  };
  const mint = {
    address: target.usdc,
    topics: logTopics(encodeEventTopics({ abi: erc20, eventName: "Transfer", args: { from: `0x${"00".repeat(20)}`, to: recipient } })),
    data: encodeAbiParameters([{ type: "uint256" }], [1_000_000n]),
  };
  return [received, mint] as const;
}

test("a successful receipt must consume the exact nonce and mint net native USDC to the recipient", () => {
  const proof = selectAttestation(burn, [wire(false)], [complete])!;
  const transactionHash = word("dd");
  const [received, mint] = destinationLogs();
  const receipt = { status: "success", transactionHash, logs: [received, mint] } as const;
  assert.equal(verifyDestinationReceipt(receipt, proof, target), transactionHash);
  assert.throws(() => verifyDestinationReceipt({ ...receipt, status: "reverted" }, proof, target), /revert/i);
  assert.throws(() => verifyDestinationReceipt({ ...receipt, logs: [received, { ...mint, address: recipient }] }, proof, target), /native USDC/i);
  assert.throws(() => verifyDestinationReceipt({ ...receipt, logs: [mint] }, proof, target), /exact CCTP/i);
});

test("a restarted worker reuses the signed mint and reconciles an external relayer using the same Circle nonce", async () => {
  const data: WithdrawalData = {
    amount: burn.amount, recipient: burn.recipient, destinationDomain: burn.destinationDomain, maxFee: burn.maxFee,
    owner: "owner", id: "a1".repeat(32), sourceTxHash: "a2".repeat(32),
  };
  const ourMint = word("c1");
  const externalMint = word("c2");
  const replacementMint = word("c3");
  const replacementRaw = "0xc3";
  const sends: string[] = [];
  let now = 1;
  let sourceReads = 0;
  let prepares = 0;
  let recoveries = 0;
  let mintFailed = false;
  let used = false;
  const unexpected = async () => { throw new Error("Unexpected write"); };
  const dependencies: WorkerDependencies = {
    stellar: {
      vault: "vault", scan: async () => undefined, ledgerTime: unexpected, market: unexpected,
      prepareSettlement: unexpected, sendSettlement: unexpected, settlementReceipt: unexpected,
      prepareVoid: unexpected, sendVoid: unexpected, voidReceipt: unexpected,
      burnCommitment: () => burn, sourceMessages: async () => { sourceReads += 1; return [wire(false)]; },
    },
    genlayer: { prepareResolution: unexpected, send: unexpected, admission: unexpected, resolution: unexpected, prepareFinalization: unexpected, envelope: unexpected, recoverEnvelope: unexpected },
    fetchIris: async () => [complete],
    destinations: new Map([[6, {
      nonceUsed: async (proof) => { assert.equal(proof.nonce, word("ab")); return used; },
      prepareMint: async (proof) => {
        assert.equal(proof.nonce, word("ab"));
        prepares += 1;
        return prepares === 1 ? { hash: ourMint, raw: "signed mint", nonce: 7 } : { hash: word("c4"), raw: "new signer nonce", nonce: 8 };
      },
      sendMint: async (proof, signed) => {
        assert.equal(proof.nonce, word("ab"));
        sends.push(signed.raw);
        if (sends.length === 1) throw new Error("Timed out sending mint");
      },
      recoverMint: async (proof, signed) => {
        assert.equal(proof.nonce, word("ab"));
        assert.equal(signed.nonce, 7);
        recoveries += 1;
        return recoveries === 1 ? { state: "replacement", transaction: { hash: replacementMint, raw: replacementRaw, nonce: 7 } } : { state: "advanced" };
      },
      receipt: async (_proof, hash) => hash === externalMint ? { state: "minted", hash } : { state: mintFailed ? "failed" : "pending" },
      findMint: async () => ({ hash: externalMint }),
    }]]),
    now: () => now, log: () => undefined,
  };
  const directory = mkdtempSync(join(tmpdir(), "prediction-cctp-"));
  try {
    const path = join(directory, "ledger.sqlite");
    let journal = new Journal(path);
    journal.ingest([{ kind: "withdrawal", data }], { ledger: 1 });
    let worker = new PredictionWorker(journal, dependencies);
    await worker.tick();
    await worker.tick();
    assert.equal(journal.listWithdrawals()[0].state, "ATTESTED");
    await worker.tick();
    assert.equal(journal.listWithdrawals()[0].state, "MINT_SUBMITTED");
    journal.close();

    now += 60_000;
    journal = new Journal(path);
    worker = new PredictionWorker(journal, dependencies);
    await worker.tick();
    assert.deepEqual(sends, ["signed mint", "signed mint"]);
    assert.equal(prepares, 1);
    assert.equal(sourceReads, 1);
    assert.equal(journal.listWithdrawals()[0].destinationTxHash, undefined);

    now += 60_000;
    await worker.tick();
    assert.deepEqual(sends, ["signed mint", "signed mint", replacementRaw]);
    assert.equal(journal.withdrawals()[0].mintHistory?.[0].hash, ourMint);
    now += 120_000;
    await worker.tick();
    assert.equal(journal.listWithdrawals()[0].state, "ATTESTED");
    assert.deepEqual(journal.withdrawals()[0].mintHistory?.map((entry) => entry.state), ["replaced", "nonce-advanced"]);
    await worker.tick();
    assert.equal(sends.at(-1), "new signer nonce");
    mintFailed = true;
    await worker.tick();
    assert.equal(journal.listWithdrawals()[0].state, "ATTESTED");
    used = true;
    now += 60_000;
    await worker.tick();
    assert.equal(journal.listWithdrawals()[0].state, "MINTED");
    assert.equal(journal.listWithdrawals()[0].destinationTxHash, externalMint);
    assert.equal(journal.listWithdrawals()[0].nonce, word("ab"));
    assert.equal(prepares, 2);
    assert.equal(sourceReads, 1);

    journal.updateWithdrawal(data, { destinationFinalized: undefined });
    assert.equal(journal.listWithdrawals()[0].state, "MINT_SUBMITTED");
    assert.equal(journal.listWithdrawals()[0].destinationTxHash, undefined);
    await new PredictionWorker(journal, dependencies).tick();
    assert.equal(journal.withdrawals()[0].destinationFinalized, true);
    assert.equal(journal.listWithdrawals()[0].destinationTxHash, externalMint);
    journal.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Base relayer validates identity, rebroadcasts exact calldata, recovers stale signer nonces, and reads mint receipts", async (t) => {
  const proof = selectAttestation(burn, [wire(false)], [complete])!;
  const hash = word("dd");
  const blockHash = word("ee");
  const logs = destinationLogs().map((log, index) => ({
    ...log, transactionHash: hash, blockHash, blockNumber: "0x1000", logIndex: toHex(index), removed: false, transactionIndex: "0x1",
  }));
  const send: Hex[] = [];
  let block = "0x1000";
  let pendingNonce = "0x7";
  let finalizedNonce = "0x7";
  let finalizedBlock: string | null = "0xfff";
  let canonical = true;
  let receiptStatus: string | null = null;
  let used = false;
  let discovery = false;
  let matchingLog = true;
  const endpoint = await rpcServer(t, ({ method, params }) => {
    switch (method) {
      case "eth_chainId": return toHex(target.chainId);
      case "eth_blockNumber": return block;
      case "eth_getTransactionCount":
        if (params?.[1] === "pending") return pendingNonce;
        assert.equal(params?.[1], "finalized");
        return finalizedNonce;
      case "eth_maxPriorityFeePerGas": return "0x3e8";
      case "eth_gasPrice": return "0x1000";
      case "eth_getBlockByNumber": {
        const tag = params?.[0];
        if (tag === "finalized") return finalizedBlock ? { number: finalizedBlock, hash: blockHash } : null;
        if (tag === "0x1000") return { number: tag, hash: canonical ? blockHash : word("ff") };
        return { number: block, hash: blockHash, baseFeePerGas: "0x1000" };
      }
      case "eth_estimateGas": return "0x415b4";
      case "eth_call": {
        const call = params?.[0] as { to: Address; data: Hex };
        assert.equal(call.to.toLowerCase(), target.transmitter.toLowerCase());
        const invocation = decodeFunctionData({ abi: transmitterAbi, data: call.data });
        if (invocation.functionName === "localDomain") return encodeFunctionResult({ abi: transmitterAbi, functionName: "localDomain", result: 6 });
        assert.equal(invocation.functionName, "usedNonces");
        assert.deepEqual(invocation.args, [proof.nonce]);
        return encodeFunctionResult({ abi: transmitterAbi, functionName: "usedNonces", result: used ? 1n : 0n });
      }
      case "eth_sendRawTransaction": {
        const raw = params?.[0] as Hex;
        send.push(raw);
        return keccak256(raw);
      }
      case "eth_getTransactionByHash": return null;
      case "eth_getTransactionReceipt": return receiptStatus === null ? null : {
        transactionHash: hash, transactionIndex: "0x1", blockHash, blockNumber: "0x1000", status: receiptStatus,
        from: recipient, to: target.transmitter, type: "0x2", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x2", gasUsed: "0x1",
        logs: matchingLog ? logs : [logs[1]], logsBloom: `0x${"00".repeat(256)}`,
      };
      case "eth_getLogs": {
        const request = params?.[0] as { fromBlock: string; toBlock: string; topics: unknown[] };
        assert.equal(request.topics[2], proof.nonce);
        return discovery ? [{ ...logs[0], blockNumber: request.toBlock }] : [];
      }
      default: throw new Error(`Unexpected RPC ${method}`);
    }
  });

  await assert.rejects(new EvmDestination(3, endpoint, generatePrivateKey()).nonceUsed(proof), /chain ID mismatch/i);
  const destination = new EvmDestination(6, endpoint, generatePrivateKey());
  assert.equal(await destination.nonceUsed(proof), false);
  assert.deepEqual(await destination.receipt(proof, hash), { state: "pending" });
  assert.ok(await destination.prepareMint(proof, 8) === undefined);
  const signed = await destination.prepareMint(proof);
  assert.ok(signed);
  const first = parseTransaction(signed.raw as TransactionSerialized);
  assert.equal(first.chainId, 84532);
  assert.equal(first.nonce, 7);
  assert.deepEqual(decodeFunctionData({ abi: transmitterAbi, data: first.data! }).args, [proof.message, proof.attestation]);
  await assert.rejects(destination.sendMint(proof, { ...signed, nonce: 8 }), /journal/i);
  await destination.sendMint(proof, signed);
  assert.deepEqual(send, [signed.raw]);

  const recovery = await destination.recoverMint(proof, signed);
  assert.equal(recovery.state, "replacement");
  if (recovery.state !== "replacement") throw new Error("Fixture expected a replacement transaction");
  const next = parseTransaction(recovery.transaction.raw as TransactionSerialized);
  assert.equal(next.nonce, first.nonce);
  assert.equal(next.data, first.data);
  assert.ok((next.maxFeePerGas ?? next.gasPrice ?? 0n) > (first.maxFeePerGas ?? first.gasPrice ?? 0n));
  pendingNonce = "0x8";
  assert.equal((await destination.recoverMint(proof, recovery.transaction)).state, "replacement");
  finalizedNonce = "0x8";
  assert.deepEqual(await destination.recoverMint(proof, recovery.transaction), { state: "advanced" });

  receiptStatus = "0x1";
  assert.deepEqual(await destination.receipt(proof, hash), { state: "confirming" });
  block = "0x1001";
  assert.deepEqual(await destination.receipt(proof, hash), { state: "confirming" });
  finalizedBlock = null;
  await assert.rejects(destination.receipt(proof, hash), /block.*not be found/i);
  canonical = false;
  assert.deepEqual(await destination.receipt(proof, hash), { state: "pending" });
  canonical = true;
  finalizedBlock = "0x1000";
  matchingLog = false;
  await assert.rejects(destination.receipt(proof, hash), /exact CCTP/i);
  matchingLog = true;
  assert.deepEqual(await destination.receipt(proof, hash), { state: "minted", hash });
  receiptStatus = "0x0";
  assert.deepEqual(await destination.receipt(proof, hash), { state: "failed" });
  used = true;
  assert.equal(await destination.nonceUsed(proof), true);
  assert.deepEqual(await destination.findMint(proof), { scanTo: "2097" });
  discovery = true;
  assert.deepEqual(await destination.findMint(proof, "2097"), { hash });
});

test("the worker can use the next available signer nonce while a mint confirms and replays a reorged mint", async (t) => {
  const journal = new Journal(":memory:");
  t.after(() => journal.close());
  const first: WithdrawalData = { ...burn, owner: "first", id: "11".repeat(32), sourceTxHash: "12".repeat(32) };
  const second = { ...first, owner: "second", id: "21".repeat(32), sourceTxHash: "22".repeat(32) };
  const firstMint = { hash: word("51"), raw: "first mint", nonce: 7, preparedAt: 1 };
  const secondMint = { hash: word("52"), raw: "second mint", nonce: 8, preparedAt: 1 };
  journal.ingest([{ kind: "withdrawal", data: first }, { kind: "withdrawal", data: second }], { ledger: 1 });
  journal.updateWithdrawal(first, {
    state: "MINT_SUBMITTED", sourceMessage: wire(false), message: complete.message, attestation, nonce: word("ab"), mint: firstMint,
  });
  journal.updateWithdrawal(second, {
    state: "ATTESTED", sourceMessage: wire(false), message: wire(true, 1_000_001, word("ad")), attestation, nonce: word("ad"),
  });
  let pendingNonce = 7;
  let firstIncluded = true;
  const sent: string[] = [];
  const unexpected = async () => { throw new Error("Unexpected worker action"); };
  const worker = new PredictionWorker(journal, {
    stellar: {
      vault: "vault", scan: async () => undefined, ledgerTime: unexpected, market: unexpected, prepareSettlement: unexpected,
      sendSettlement: unexpected, settlementReceipt: unexpected, prepareVoid: unexpected, sendVoid: unexpected,
      voidReceipt: unexpected, burnCommitment: () => burn, sourceMessages: unexpected,
    },
    genlayer: { prepareResolution: unexpected, send: unexpected, admission: unexpected, resolution: unexpected,
      prepareFinalization: unexpected, envelope: unexpected, recoverEnvelope: unexpected },
    destinations: new Map([[6, {
      receipt: async (_proof, hash) => ({ state: hash === firstMint.hash && !firstIncluded ? "pending" : "confirming" }),
      nonceUsed: async () => false,
      findMint: unexpected,
      recoverMint: unexpected,
      prepareMint: async (_proof, minimumNonce) => {
        assert.equal(minimumNonce, 8);
        if (pendingNonce < minimumNonce) return undefined;
        return secondMint;
      },
      sendMint: async (_proof, signed) => { sent.push(signed.raw); },
    }]]),
    now: () => 1, log: () => undefined,
  });
  await worker.tick();
  assert.deepEqual(sent, []);
  pendingNonce = 8;
  await worker.tick();
  assert.deepEqual(sent, [secondMint.raw]);
  assert.deepEqual(journal.listWithdrawals().map((row) => row.state), ["MINT_SUBMITTED", "MINT_SUBMITTED"]);
  firstIncluded = false;
  pendingNonce = 7;
  await worker.tick();
  assert.deepEqual(sent, [secondMint.raw, firstMint.raw]);
  assert.equal(journal.withdrawals()[0].mint?.nonce, firstMint.nonce);
});

test("Iris reads stay bound to the Stellar source hash and treat missing attestations as pending", async () => {
  const source = "17".repeat(32);
  const mock = (response: Response) => async (request: RequestInfo | URL) => {
    assert.equal(String(request), `https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=${source}`);
    return response;
  };
  assert.deepEqual(await irisMessages(source, mock(new Response(null, { status: 404 }))), []);
  assert.deepEqual(await irisMessages(source, mock(Response.json({ sourceTxHash: source, messages: [complete] }))), [complete]);
  await assert.rejects(irisMessages(source, mock(Response.json({ sourceTxHash: "18".repeat(32), messages: [] }))), /Stellar burn/i);
  await assert.rejects(irisMessages(source, mock(new Response("x".repeat(262_145)))), /size limit/i);
});

test("CCTP recovery can find an external mint after its RPC log becomes visible at the head", async (t) => {
  const proof = selectAttestation(burn, [wire(false)], [complete])!;
  const transactionHash = word("01");
  const mintHeight = 4_001n;
  let indexedHeight = mintHeight - 1n;
  const endpoint = await rpcServer(t, ({ method, params }) => {
    if (method === "eth_chainId") return toHex(target.chainId);
    if (method === "eth_call") return encodeFunctionResult({ abi: transmitterAbi, functionName: "localDomain", result: target.domain });
    if (method === "eth_blockNumber") return toHex(indexedHeight);
    assert.equal(method, "eth_getLogs");
    const range = params?.[0] as { fromBlock: string; toBlock: string };
    assert.ok(BigInt(range.toBlock) <= indexedHeight);
    if (BigInt(range.fromBlock) > mintHeight || BigInt(range.toBlock) < mintHeight) return [];
    return [{
      ...destinationLogs()[0], transactionHash, blockHash: word("ee"), blockNumber: toHex(mintHeight),
      logIndex: "0x0", removed: false, transactionIndex: "0x0",
    }];
  });
  const destination = new EvmDestination(6, endpoint, generatePrivateKey());
  const pending = await destination.findMint(proof);
  assert.deepEqual(pending, { scanTo: "2000" });
  indexedHeight = mintHeight;
  assert.deepEqual(await destination.findMint(proof, pending.scanTo), { hash: transactionHash });
});

test("Arbitrum Sepolia validates the Circle domain before looking up the nonce", async (t) => {
  const arbitrum = destinationRoute(3);
  const withRoute = (message: Hex): Hex => {
    const payload = Buffer.from(message.slice(2), "hex");
    payload.writeUInt32BE(arbitrum.domain, 8);
    return `0x${payload.toString("hex")}`;
  };
  const proof = selectAttestation({ ...burn, destinationDomain: arbitrum.domain }, [withRoute(wire(false))], [
    { ...complete, message: withRoute(complete.message) },
  ])!;
  let domain = 6;
  const endpoint = await rpcServer(t, ({ method, params }) => {
    if (method === "eth_chainId") return toHex(arbitrum.chainId);
    assert.equal(method, "eth_call");
    const call = params?.[0] as { to: Address; data: Hex };
    assert.equal(call.to.toLowerCase(), arbitrum.transmitter.toLowerCase());
    const invocation = decodeFunctionData({ abi: transmitterAbi, data: call.data });
    if (invocation.functionName === "localDomain") return encodeFunctionResult({ abi: transmitterAbi, functionName: "localDomain", result: domain });
    assert.deepEqual(invocation.args, [proof.nonce]);
    return encodeFunctionResult({ abi: transmitterAbi, functionName: "usedNonces", result: 1n });
  });
  const destination = new EvmDestination(arbitrum.domain, endpoint, generatePrivateKey());
  await assert.rejects(destination.nonceUsed(proof), /transmitter domain mismatch/i);
  domain = arbitrum.domain;
  assert.equal(await destination.nonceUsed(proof), true);
});
