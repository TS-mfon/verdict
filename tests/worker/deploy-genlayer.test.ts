import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { testnetBradbury } from "genlayer-js/chains";
import { encodeAbiParameters, encodeEventTopics, keccak256, parseAbiItem, toHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { rpcServer } from "./rpc-fixture";

test("Bradbury deployment uses the signed envelope hash for EVM receipt and CLI resume", async (t) => {
  const key = generatePrivateKey();
  const signer = privateKeyToAccount(key).address;
  const consensus = testnetBradbury.consensusMainContract!.address;
  const resolver = `0x${"10".repeat(20)}` as const;
  const protocol = `0x${"a0".repeat(32)}` as const;
  const genesis = "0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4";
  const admitted = parseAbiItem("event NewTransaction(bytes32 indexed txId, address indexed recipient, address indexed activator)");
  const event = { address: consensus, data: "0x", topics: encodeEventTopics({
    abi: [admitted], eventName: "NewTransaction", args: { txId: protocol, recipient: resolver, activator: signer },
  }) };
  let envelope: Hex | undefined;
  const receiptRequests: unknown[] = [];
  const endpoint = await rpcServer(t, ({ method, params }) => {
    switch (method) {
      case "eth_chainId": return toHex(testnetBradbury.id);
      case "eth_blockNumber": return "0x4";
      case "eth_getBlockByNumber": {
        if (params?.[0] === "0x0") return { hash: genesis, number: "0x0", timestamp: "0x0", transactions: [] };
        return { hash: genesis, number: "0x4", timestamp: "0x4", transactions: [] };
      }
      case "eth_getTransactionCount": return "0x1";
      case "eth_estimateGas": return "0x186a0";
      case "eth_gasPrice": return "0xa";
      case "eth_call": return encodeAbiParameters([{ type: "uint256" }], [0n]);
      case "eth_sendRawTransaction":
        assert.equal(envelope, undefined);
        envelope = keccak256(params?.[0] as Hex);
        return envelope;
      case "eth_getTransactionReceipt":
        receiptRequests.push(params?.[0]);
        return {
          transactionHash: params?.[0], status: params?.[0] === envelope ? "0x1" : "0x0", from: signer, to: consensus,
          blockNumber: "0x4", blockHash: genesis, logs: [event],
        };
      default: throw new Error(`Unexpected RPC ${method}`);
    }
  });
  const run = promisify(execFile);
  const environment = { NODE_ENV: "test", GENLAYER_NETWORK: "bradbury", GENLAYER_RPC_URL: endpoint, GENLAYER_SIGNER_KEY: key } as const;
  const launch = (...args: string[]) => run(process.execPath, ["--import", "tsx", "scripts/deploy-genlayer.ts", ...args], {
    // Two subprocess launches share a cold tsx start on busy CI runners.
    env: environment, timeout: 60_000,
  }).catch((error: { stdout?: string; stderr?: string }) => ({ stdout: error.stdout ?? "", stderr: error.stderr ?? "" }));
  const fresh = await launch();
  assert.ok(envelope);
  assert.notEqual(envelope, protocol);
  assert.equal(JSON.parse(fresh.stdout).submission, envelope);
  assert.ok(receiptRequests.length > 0);
  assert.ok(receiptRequests.every((value) => value === envelope));
  assert.match(fresh.stderr, /AddressManager/);

  receiptRequests.length = 0;
  const resumed = await launch("--resume", envelope);
  assert.equal(JSON.parse(resumed.stdout).submission, envelope);
  assert.ok(receiptRequests.length > 0);
  assert.ok(receiptRequests.every((value) => value === envelope));
  assert.match(resumed.stderr, /AddressManager/);
});
