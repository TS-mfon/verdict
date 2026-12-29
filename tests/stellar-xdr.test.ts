import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, Networks, StrKey, scValToNative, type rpc, type xdr } from "@stellar/stellar-sdk";
import { muxedDepositAddress, prepareOperation, remoteEvmRecipient, verifyMuxedDeposit, variant, u64, toHex } from "../src/lib/stellar.ts";

test("Stellar deposit IDs encode two distinct Protocol 30 muxed contract recipients", () => {
  const vault = StrKey.encodeContract(new Uint8Array(32).fill(7));
  const alice = muxedDepositAddress(vault, 1n);
  const bob = muxedDepositAddress(vault, (1n << 63n) + 2n);
  assert.ok(alice.startsWith("W") && bob.startsWith("W"));
  assert.notEqual(alice, bob);
  assert.equal(Address.fromScVal(verifyMuxedDeposit(bob, vault)).toString(), bob);
  assert.throws(() => verifyMuxedDeposit(alice, StrKey.encodeContract(new Uint8Array(32).fill(3))));
  assert.throws(() => muxedDepositAddress(vault, 0n));
});

test("XDR encodes nonzero EVM recipients and Soroban enum variants", () => {
  assert.equal(toHex(scValToNative(remoteEvmRecipient("0x" + "ef".repeat(20)))), "00".repeat(12) + "ef".repeat(20));
  assert.throws(() => remoteEvmRecipient("0x" + "0".repeat(40)));
  assert.deepEqual(scValToNative(variant("Amm")), ["Amm"]);
  assert.equal(scValToNative(u64(25)), 25n);
});

test("unfunded Testnet accounts get an actionable activation message", async () => {
  const client = {
    getNetwork: async () => ({ passphrase: Networks.TESTNET }),
    getAccount: async (source: string) => { throw new Error("Account not found: " + source); },
  } as unknown as rpc.Server;
  await assert.rejects(
    () => prepareOperation(client, Keypair.random().publicKey(), {} as xdr.Operation),
    /Add test funds first/,
  );
});
