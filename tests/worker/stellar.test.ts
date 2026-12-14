import assert from "node:assert/strict";
import test from "node:test";
import { Account, Address, Contract, Keypair, Networks, nativeToScVal, SorobanDataBuilder, StrKey, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { STELLAR_CCTP_TRANSMITTER } from "../../src/server/cctp-proof";
import type { Market, WithdrawalData } from "../../src/server/journal";
import { stellarReceiptMatchesHash } from "../../src/lib/stellar";
import { decodeVaultEvent, Stellar } from "../../src/server/stellar";
import { rpcServer } from "./rpc-fixture";

const txHash = "12".repeat(32);
const owner = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const recipient = "00".repeat(12) + "ab".repeat(20);
const vault = StrKey.encodeContract(Buffer.alloc(32, 2));
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
const sym = (value: string) => xdr.ScVal.scvSymbol(value);
const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const address = Address.fromString(owner).toScVal();
const map = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.entries(fields).sort(([left], [right]) => left.localeCompare(right))
  .map(([key, val]) => new xdr.ScMapEntry({ key: sym(key), val })));

const market = {
  creator: address, kind: xdr.ScVal.scvVec([sym("Amm")]), terms_hash: bytes("ab".repeat(32)), closes_at: u64(1_000n),
  resolves_at: u64(1_001n), resolve_by: u64(1_100n), outcome: xdr.ScVal.scvVoid(),
  genlayer_tx: xdr.ScVal.scvVoid(), evidence_hash: xdr.ScVal.scvVoid(),
};

test("Stellar event decoder preserves u64 market IDs and reads timeout settlements", () => {
  const id = (1n << 64n) - 1n;
  const event = decodeVaultEvent({ topic: [sym("mkt_new"), u64(id)], value: map(market), txHash });
  assert.deepEqual(event, { kind: "market", data: {
    id: "18446744073709551615", creator: owner, kind: "Amm", termsHash: "ab".repeat(32), closesAt: 1000, resolvesAt: 1001,
    resolveBy: 1100, sourceTxHash: txHash,
  } });
  const timeout = decodeVaultEvent({ topic: [sym("mkt_set"), u64(id)], value: map({ ...market, outcome: xdr.ScVal.scvVec([sym("Void")]) }), txHash });
  assert.equal(timeout.kind, "settlement");
  if (timeout.kind === "settlement") {
    assert.equal(timeout.settlement.outcome, "VOID");
    assert.equal(timeout.settlement.genlayerTx, undefined);
    assert.equal(timeout.settlement.settlementTx, txHash);
  }
});

test("Stellar burn decoder reads the owner's exact burn ID, amount, fee, and destination", () => {
  const id = "bd".repeat(32);
  const event = decodeVaultEvent({
    topic: [sym("cctp_burn"), address, bytes(id)],
    value: map({ amount: i128(10_000_010n), max_fee: i128(10n), destination_domain: xdr.ScVal.scvU32(6), recipient: bytes(recipient) }),
    txHash,
  });
  assert.deepEqual(event, { kind: "withdrawal", data: { id, owner, amount: "10000010", destinationDomain: 6, recipient, maxFee: "10", sourceTxHash: txHash } });
});

function pagingToken(ledger: number, ledgerEnd = false) {
  const transactionOrder = (BigInt(ledger) << 32n) + (ledgerEnd ? 0xffff_ffffn : 0x1000n);
  return `${String(transactionOrder).padStart(19, "0")}-${ledgerEnd ? 4_294_967_295 : 0}`;
}

test("Stellar resumes at the ledger RPC actually scanned, even if newer ledgers are available", async (t) => {
  const oldestLedger = 1_000;
  const latestLedger = 22_000;
  const skippedHead = 11_000;
  const eventLedger = skippedHead + 10;
  const eventToken = pagingToken(eventLedger);
  const starts: (number | string | undefined)[] = [];
  const endpoint = await rpcServer<{ startLedger?: number; pagination: { cursor?: string } }>(t, ({ method, params }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    if (method === "getHealth") return { oldestLedger, latestLedger };
    assert.equal(method, "getEvents");
    const start = params?.pagination.cursor ?? params?.startLedger;
    starts.push(start);
    if (start === oldestLedger) return { events: [], oldestLedger, latestLedger, cursor: pagingToken(skippedHead - 1, true) };
    if (start === skippedHead) return { oldestLedger, latestLedger, cursor: eventToken, events: [{
      id: eventToken, ledger: eventLedger, contractId: vault, type: "contract", txHash,
      topic: [sym("mkt_new"), u64(1n)].map((value) => value.toXdr("base64")), value: map(market).toXdr("base64"),
    }] };
    assert.equal(start, eventToken);
    return { events: [], oldestLedger, latestLedger, cursor: pagingToken(latestLedger, true) };
  });
  const stellar = new Stellar(vault, endpoint, Keypair.random().secret());
  const first = await stellar.scan(undefined, oldestLedger);
  assert.deepEqual(first, { events: [], cursor: { ledger: skippedHead } });
  const budgetLimited = await stellar.scan(first.cursor, oldestLedger);
  assert.equal(budgetLimited?.events[0].kind, "market");
  assert.deepEqual(budgetLimited?.cursor, { ledger: eventLedger, cursor: eventToken });
  const last = await stellar.scan(budgetLimited.cursor, oldestLedger);
  assert.deepEqual(last, { events: [], cursor: { ledger: latestLedger + 1 } });
  assert.equal(await stellar.scan(last.cursor, oldestLedger), undefined);
  assert.deepEqual(starts, [oldestLedger, skippedHead, eventToken]);
});

test("Stellar uses the indexed close time without downloading the latest ledger's transaction metadata", async (t) => {
  const endpoint = await rpcServer(t, ({ method }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    assert.equal(method, "getHealth");
    return { latestLedger: 5, oldestLedger: 1, latestLedgerCloseTime: "1700000000" };
  });
  const stellar = new Stellar(vault, endpoint, Keypair.random().secret());
  assert.equal(await stellar.ledgerTime(), 1_700_000_000);
});

test("Stellar uses the archive to scan the retained cursor without advancing over a gap", async (t) => {
  const primary = await rpcServer(t, ({ method }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    assert.equal(method, "getHealth");
    return { oldestLedger: 100, latestLedger: 110 };
  });
  const archive = await rpcServer<{ startLedger?: number }>(t, ({ method, params }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    if (method === "getHealth") return { oldestLedger: 1, latestLedger: 105 };
    assert.equal(method, "getEvents");
    assert.equal(params?.startLedger, 25);
    return { events: [], oldestLedger: 1, latestLedger: 105, cursor: pagingToken(105, true) };
  });
  const signer = Keypair.random();
  await assert.rejects(new Stellar(vault, primary, signer.secret()).scan(undefined, 25), /older than RPC history/i);
  const withArchive = new Stellar(vault, primary, signer.secret(), archive);
  assert.deepEqual(await withArchive.scan(undefined, 25), { events: [], cursor: { ledger: 106 } });
});

function contractEvent(emitter: string, topics: xdr.ScVal[], data: xdr.ScVal) {
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(), type: xdr.ContractEventType.contract,
    contractId: new xdr.ContractId(StrKey.decodeContract(emitter)),
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
  });
}

function receipt(envelopeXdr: string, events: xdr.ContractEvent[], version: 3 | 4) {
  const ext = xdr.ExtensionPoint.v0();
  const resultMeta = version === 3
    ? xdr.TransactionMeta.v3(new xdr.TransactionMetaV3({
      ext, operations: [], txChangesBefore: [], txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMeta({
        ext: xdr.SorobanTransactionMetaExt.v0(), events, returnValue: xdr.ScVal.scvVoid(), diagnosticEvents: [],
      }),
    }))
    : xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({
      ext, txChangesBefore: [], txChangesAfter: [], sorobanMeta: null, events: [], diagnosticEvents: [],
      operations: [new xdr.OperationMetaV2({ ext, changes: [], events })],
    }));
  return {
    status: "SUCCESS", envelopeXdr, resultMetaXdr: resultMeta.toXdr("base64"),
    resultXdr: new xdr.TransactionResult({
      feeCharged: 100n, result: xdr.TransactionResultResult.txSuccess([]), ext: xdr.TransactionResultExt.v0(),
    }).toXdr("base64"),
  };
}

function operationEnvelope(signer: Keypair, operation: xdr.Operation) {
  const tx = new TransactionBuilder(new Account(signer.publicKey(), "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(operation).setTimebounds(0, 1200).build();
  tx.sign(signer);
  return tx;
}

test("a fee-bump envelope proves both its fee-bump hash and the included inner transaction hash", () => {
  const inner = operationEnvelope(Keypair.random(), new Contract(vault).call("market", u64(1n)));
  const feePayer = Keypair.random();
  const outer = TransactionBuilder.buildFeeBumpTransaction(feePayer, "200", inner, Networks.TESTNET);
  outer.sign(feePayer);
  const wrapped = { envelopeXdr: xdr.TransactionEnvelope.fromXdr(outer.toXDR(), "base64") };
  assert.ok(stellarReceiptMatchesHash(wrapped, Buffer.from(outer.hash()).toString("hex")));
  assert.ok(stellarReceiptMatchesHash(wrapped, Buffer.from(inner.hash()).toString("hex")));
  assert.equal(stellarReceiptMatchesHash(wrapped, txHash), false);
});

test("Stellar reads commitments, signs locally, and binds a confirmed settlement to the actual envelope", async (t) => {
  const signer = Keypair.random();
  const finalized = { outcome: "NO", genlayerTx: "34".repeat(32), evidenceHash: "ef".repeat(32), evidence: "{}" } as const;
  const { data } = decodeVaultEvent({ topic: [sym("mkt_new"), u64(1n)], value: map(market), txHash });
  assert.ok("termsHash" in data);
  const row: Market = { ...data, state: "AWAITING_SETTLEMENT", resolution: finalized };
  const settled = contractEvent(vault, [sym("mkt_set"), u64(1n)], map({
    ...market, outcome: xdr.ScVal.scvVec([sym("No")]), genlayer_tx: bytes(finalized.genlayerTx), evidence_hash: bytes(finalized.evidenceHash),
  }));
  const account = new xdr.AccountEntry({
    accountId: signer.xdrPublicKey(), balance: 50_000_000n, seqNum: 6n, numSubEntries: 0, inflationDest: null,
    flags: 0, homeDomain: "", thresholds: Uint8Array.of(1, 0, 0, 0), signers: [], ext: xdr.AccountEntryExt.v0(),
  });
  let raw: string | undefined;
  let included = false;
  let submissions = 0;
  const endpoint = await rpcServer<{ keys?: string[]; transaction?: string; hash?: string }>(t, ({ method, params }) => {
    switch (method) {
      case "getNetwork": return { passphrase: Networks.TESTNET };
      case "getLedgerEntries": return { latestLedger: 100, entries: [{ key: params?.keys?.[0], xdr: xdr.LedgerEntryData.account(account).toXdr("base64") }] };
      case "simulateTransaction": return {
        latestLedger: 100, minResourceFee: "100", transactionData: new SorobanDataBuilder().build().toXdr("base64"),
        results: [{ xdr: map(market).toXdr("base64"), auth: [] }],
      };
      case "sendTransaction": {
        raw = params?.transaction;
        assert.ok(raw);
        const tx = TransactionBuilder.fromXDR(raw, Networks.TESTNET);
        assert.ok(tx instanceof Transaction);
        assert.equal(tx.signatures.length, 1);
        assert.equal(tx.source, signer.publicKey());
        submissions++;
        return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex"), latestLedger: 100 };
      }
      case "getTransaction": return included ? { ...receipt(raw!, [settled], 3), txHash: params?.hash } : { status: "NOT_FOUND" };
      default: throw new Error(`Unexpected RPC ${method}`);
    }
  });
  const stellar = new Stellar(vault, endpoint, signer.secret());
  const { sourceTxHash: _created, ...live } = data;
  assert.deepEqual(await stellar.market(row.id), { data: live, settlement: undefined });
  const signed = await stellar.prepareSettlement(row, 1050);
  assert.equal(signed.expiresAt, row.resolveBy - 1);
  assert.equal(submissions, 0);
  const transaction = TransactionBuilder.fromXDR(signed.raw, Networks.TESTNET);
  assert.ok(transaction instanceof Transaction);
  assert.equal(transaction.sequence, "7");
  const [operation] = transaction.operations;
  assert.equal(operation.type, "invokeHostFunction");
  if (operation.type === "invokeHostFunction" && operation.func.type === "hostFunctionTypeInvokeContract") {
    assert.equal(operation.func.value.functionName.toString(), "settle_market");
  }
  await assert.rejects(stellar.sendSettlement({ ...row, id: "2" }, signed), /journal mismatch/i);
  await stellar.sendSettlement(row, signed);
  assert.equal(submissions, 1);
  assert.equal(await stellar.settlementReceipt(row, signed), undefined);
  included = true;
  assert.deepEqual(await stellar.settlementReceipt(row, signed), {
    outcome: finalized.outcome, evidenceHash: finalized.evidenceHash, genlayerTx: finalized.genlayerTx, settlementTx: signed.hash,
  });
  raw = operationEnvelope(signer, new Contract(vault).call("market", u64(1n))).toXDR();
  await assert.rejects(stellar.settlementReceipt(row, signed), /different settlement receipt/i);
});

test("Stellar signs and verifies the deadline refund when GenLayer has no usable result", async (t) => {
  const signer = Keypair.random();
  const event = decodeVaultEvent({ topic: [sym("mkt_new"), u64(1n)], value: map(market), txHash });
  assert.equal(event.kind, "market");
  if (event.kind !== "market") throw new Error("Expected a market event");
  const row: Market = { ...event.data, state: "OPEN" };
  const refunded = contractEvent(vault, [sym("mkt_set"), u64(1n)], map({
    ...market, outcome: xdr.ScVal.scvVec([sym("Void")]),
  }));
  const account = new xdr.AccountEntry({
    accountId: signer.xdrPublicKey(), balance: 50_000_000n, seqNum: 8n, numSubEntries: 0, inflationDest: null,
    flags: 0, homeDomain: "", thresholds: Uint8Array.of(1, 0, 0, 0), signers: [], ext: xdr.AccountEntryExt.v0(),
  });
  let raw: string | undefined;
  let included = false;
  let submissions = 0;
  const endpoint = await rpcServer<{ keys?: string[]; transaction?: string; hash?: string }>(t, ({ method, params }) => {
    switch (method) {
      case "getNetwork": return { passphrase: Networks.TESTNET };
      case "getLedgerEntries": return { latestLedger: 100, entries: [{ key: params?.keys?.[0], xdr: xdr.LedgerEntryData.account(account).toXdr("base64") }] };
      case "simulateTransaction": return {
        latestLedger: 100, minResourceFee: "100", transactionData: new SorobanDataBuilder().build().toXdr("base64"),
        results: [{ xdr: map(market).toXdr("base64"), auth: [] }],
      };
      case "sendTransaction": {
        raw = params?.transaction;
        assert.ok(raw);
        const tx = TransactionBuilder.fromXDR(raw, Networks.TESTNET);
        assert.ok(tx instanceof Transaction);
        assert.equal(tx.source, signer.publicKey());
        submissions++;
        return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex"), latestLedger: 100 };
      }
      case "getTransaction": return included ? { ...receipt(raw!, [refunded], 3), txHash: params?.hash } : { status: "NOT_FOUND" };
      default: throw new Error(`Unexpected RPC ${method}`);
    }
  });
  const stellar = new Stellar(vault, endpoint, signer.secret());
  const signed = await stellar.prepareVoid(row, 1200);
  assert.equal(signed.expiresAt, 1380);
  const transaction = TransactionBuilder.fromXDR(signed.raw, Networks.TESTNET);
  assert.ok(transaction instanceof Transaction);
  const [operation] = transaction.operations;
  assert.equal(operation.type, "invokeHostFunction");
  if (operation.type === "invokeHostFunction" && operation.func.type === "hostFunctionTypeInvokeContract") {
    assert.equal(operation.func.value.functionName.toString(), "void_expired");
  }
  await assert.rejects(stellar.sendVoid({ ...row, id: "2" }, signed), /journal mismatch/i);
  await stellar.sendVoid(row, signed);
  assert.equal(submissions, 1);
  assert.equal(await stellar.voidReceipt(row, signed), undefined);
  included = true;
  assert.deepEqual(await stellar.voidReceipt(row, signed), { outcome: "VOID", settlementTx: signed.hash });
});

test("Stellar obtains Circle messages only from the exact authorized burn receipt", async (t) => {
  const signer = Keypair.random();
  const domain = xdr.ScVal.scvU32(6);
  const amount = i128(10_000_010n);
  const fee = i128(10n);
  const id = "bd".repeat(32);
  const operation = new Contract(vault).call("withdraw_cctp", address, bytes(id), amount, domain, bytes(recipient), fee);
  const tx = operationEnvelope(signer, operation);
  const sourceTxHash = Buffer.from(tx.hash()).toString("hex");
  const withdrawal: WithdrawalData = { id, owner, sourceTxHash, recipient, amount: "10000010", maxFee: "10", destinationDomain: 6 };
  const events = [
    contractEvent(STELLAR_CCTP_TRANSMITTER, [sym("message_sent")], map({ message: bytes("cd".repeat(376)) })),
    contractEvent(vault, [sym("cctp_burn"), address, bytes(id)], map({ amount, max_fee: fee, destination_domain: domain, recipient: bytes(recipient) })),
  ];
  const endpoint = await rpcServer<{ hash: string }>(t, ({ method, params }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    assert.equal(method, "getTransaction");
    return { ...receipt(tx.toXDR(), events, 4), txHash: params?.hash };
  });
  const stellar = new Stellar(vault, endpoint, signer.secret());
  assert.equal(stellar.burnCommitment(withdrawal).vault, `0x${Buffer.from(StrKey.decodeContract(vault)).toString("hex")}`);
  assert.deepEqual(await stellar.sourceMessages(withdrawal), [`0x${"cd".repeat(376)}`]);
  await assert.rejects(stellar.sourceMessages({ ...withdrawal, amount: "10000020" }), /authorized vault burn/i);

  const primary = await rpcServer(t, ({ method }) => {
    if (method === "getNetwork") return { passphrase: Networks.TESTNET };
    assert.equal(method, "getTransaction");
    return { status: "NOT_FOUND" };
  });
  const withArchive = new Stellar(vault, primary, signer.secret(), endpoint);
  assert.deepEqual(await withArchive.sourceMessages(withdrawal), [`0x${"cd".repeat(376)}`]);
});
