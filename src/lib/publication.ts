import { Contract, Keypair, Networks, StrKey, Transaction, TransactionBuilder, scValToNative, type rpc } from "@stellar/stellar-sdk";
import { decodeVaultEvent } from "../server/stellar.ts";
import { bytes32, i128, stellarReceiptMatchesHash, toHex, u64, variant } from "./stellar.ts";
import type { MarketTerms } from "./terms.ts";

export function verifySignedCreation(envelope: string, txHash: string, vault: string, curator: string, terms: MarketTerms, termsHash: string) {
  const transaction = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
  const signer = Keypair.fromPublicKey(curator);
  if (!(transaction instanceof Transaction) || transaction.source !== curator || transaction.operations.length !== 1
    || toHex(transaction.hash()) !== txHash || !transaction.signatures.some(signature => signer.verify(transaction.hash(), signature.signature))) {
    throw new Error("Approve market creation with the configured curator wallet.");
  }
  const [operation] = transaction.operations;
  if (operation.type !== "invokeHostFunction" || operation.source || operation.func.type !== "hostFunctionTypeInvokeContract") {
    throw new Error("The approval does not contain a market creation.");
  }
  const args = operation.func.value.args;
  const kind = args[4] ? scValToNative(args[4]) : undefined;
  const seed = args[5]?.type === "scvI128" ? scValToNative(args[5]) : undefined;
  if (typeof seed !== "bigint" || !Array.isArray(kind) || kind.length !== 1
    || !((kind[0] === "Pooled" && seed === 0n) || (kind[0] === "Amm" && seed > 0n))) {
    throw new Error("The approval contains an invalid market type or liquidity amount.");
  }
  const expected = new Contract(vault).call("create_market", bytes32(termsHash), u64(terms.closes_at), u64(terms.resolves_at),
    u64(terms.resolve_by), variant(kind[0]), i128(seed)).body.value;
  if (!expected || !("hostFunction" in expected) || operation.func.toXdr("base64") !== expected.hostFunction.toXdr("base64")) {
    throw new Error("The approved market does not match the published terms.");
  }
}

export function verifiedMarket(
  receipt: rpc.Api.GetSuccessfulTransactionResponse,
  txHash: string,
  vault: string,
  creator: string,
  terms: MarketTerms,
  termsHash: string,
) {
  if (!stellarReceiptMatchesHash(receipt, txHash)) throw new Error("The receipt belongs to a different transaction.");
  const primary = receipt.events.contractEventsXdr.flat();
  const metadata = receipt.resultMetaXdr;
  const events = primary.length ? primary : metadata.type === "v4" ? metadata.value.operations.flatMap(operation => operation.events)
    : metadata.type === "v3" ? metadata.value.sorobanMeta?.events ?? [] : [];
  const matches = events.filter(event => {
    const first = event.body.value.topics[0];
    return event.type.name === "contract" && !!event.contractId
      && StrKey.encodeContract(event.contractId.value) === vault && first?.type === "scvSymbol" && first.value === "mkt_new";
  }).map(event => decodeVaultEvent({ topic: event.body.value.topics, value: event.body.value.data, txHash }))
    .flatMap(event => event.kind === "market" && event.data.creator === creator && event.data.termsHash === termsHash
      && event.data.closesAt === terms.closes_at && event.data.resolvesAt === terms.resolves_at && event.data.resolveBy === terms.resolve_by
      ? [event.data] : []);
  if (matches.length !== 1) throw new Error("The confirmed market does not match the published terms.");
  return matches[0];
}
