import assert from "node:assert/strict";
import test from "node:test";
import {
  Account, Contract, Keypair, SorobanDataBuilder, StrKey, Transaction, rpc, xdr,
} from "@stellar/stellar-sdk";
import { validateSponsoredOperation } from "../src/lib/relayer-policy.ts";
import { sponsorLocally, type RelayerServer } from "../src/lib/stellar-relayer.ts";

const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
const foreign = StrKey.encodeContract(Buffer.alloc(32, 8));

function invocation(target: string) {
  const operation = new Contract(target).call("market", xdr.ScVal.scvU64(1n));
  const hostFunction = (operation.body as unknown as {
    invokeHostFunctionOp: { hostFunction: xdr.HostFunction };
  }).invokeHostFunctionOp.hostFunction;
  const invokeContract = (hostFunction as unknown as { invokeContract: xdr.InvokeContractArgs }).invokeContract;
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invokeContract),
      subInvocations: [],
    }),
  });
  return { hostFunction, body: { func: hostFunction.toXDR("base64"), auth: [entry.toXDR("base64")] } };
}

function simulation(minResourceFee = "100"): rpc.Api.SimulateTransactionResponse {
  return {
    latestLedger: 100,
    minResourceFee,
    transactionData: new SorobanDataBuilder().build().toXdr("base64"),
    results: [{ xdr: xdr.ScVal.scvVoid().toXDR("base64"), auth: [] }],
  } as unknown as rpc.Api.SimulateTransactionResponse;
}

function sponsorDeps(server: RelayerServer, sponsor: Keypair, maxResourceFee = 5_000_000) {
  return {
    server,
    keypair: sponsor,
    policy: { vault, accountWasmHash: "aa", verifySmartAccount: async () => false },
    maxResourceFee,
    sleep: async () => {},
    confirmAttempts: 1,
  };
}

test("local sponsorship never double-increments the sponsor sequence", async () => {
  const sponsor = Keypair.random();
  const { body } = invocation(vault);
  const sequences: string[] = [];
  let sentSequence = "";
  const server: RelayerServer = {
    getAccount: async () => new Account(sponsor.publicKey(), "100"),
    simulateTransaction: async transaction => {
      sequences.push((transaction as Transaction).sequence);
      return simulation();
    },
    sendTransaction: async transaction => {
      const tx = transaction as Transaction;
      sentSequence = tx.sequence;
      return {
        status: "PENDING",
        hash: Buffer.from(tx.hash()).toString("hex"),
        latestLedger: 100,
      } as never;
    },
    getTransaction: async hash => ({ status: "SUCCESS", ledger: 101, hash } as never),
    getContractWasmByContractId: async () => new Uint8Array(),
  };

  const result = await sponsorLocally(body, sponsorDeps(server, sponsor));
  assert.equal(result.status, "confirmed");
  assert.deepEqual(sequences, ["101"]);
  assert.equal(sentSequence, "101");
});

test("local sponsorship refreshes the sequence after txBadSeq and caps resource fees", async () => {
  const sponsor = Keypair.random();
  const { body } = invocation(vault);
  let accountCalls = 0;
  const sentSequences: string[] = [];
  const retrying: RelayerServer = {
    getAccount: async () => {
      accountCalls += 1;
      return new Account(sponsor.publicKey(), accountCalls === 1 ? "200" : "201");
    },
    simulateTransaction: async () => simulation(),
    sendTransaction: async transaction => {
      const tx = transaction as Transaction;
      sentSequences.push(tx.sequence);
      if (sentSequences.length === 1) return { status: "ERROR", errorResult: { result: { type: "txBadSeq" } } } as never;
      return {
        status: "PENDING",
        hash: Buffer.from(tx.hash()).toString("hex"),
        latestLedger: 100,
      } as never;
    },
    getTransaction: async hash => ({ status: "SUCCESS", ledger: 101, hash } as never),
    getContractWasmByContractId: async () => new Uint8Array(),
  };

  const result = await sponsorLocally(body, sponsorDeps(retrying, sponsor));
  assert.equal(result.status, "confirmed");
  assert.equal(accountCalls, 2);
  assert.deepEqual(sentSequences, ["201", "202"]);

  const expensive: RelayerServer = {
    ...retrying,
    simulateTransaction: async () => simulation("6000000"),
  };
  await assert.rejects(
    sponsorLocally(body, sponsorDeps(expensive, sponsor, 5_000_000)),
    (error: Error & { status?: number }) => error.status === 413,
  );
});

test("sponsorship policy only allows the configured vault and verified accounts", async () => {
  const policy = { vault, accountWasmHash: "aa", verifySmartAccount: async () => false };
  const allowed = await validateSponsoredOperation(invocation(vault).body, policy);
  assert.equal(allowed.kind, "vault");
  await assert.rejects(validateSponsoredOperation(invocation(foreign).body, policy), /not eligible/i);
});
