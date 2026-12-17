import { createAccount, createClient, isSuccessful } from "genlayer-js";
import type { TransactionFeeOptions } from "genlayer-js/types";
import { studioDevnet, studionet, testnetBradbury } from "genlayer-js/chains";
import { TransactionHashVariant, type Hash as ProtocolHash } from "genlayer-js/types";
import {
  createPublicClient, getAddress, http, keccak256, parseAbiItem, parseEventLogs,
  parseTransaction, recoverTransactionAddress, type Address, type Hex, type TransactionSerialized,
} from "viem";
import { verifyFinalResolution } from "./genlayer-proof";
import { hash32, type SignedTransaction, type TransactionRecovery } from "./journal";

const chains = { bradbury: testnetBradbury, studionet, "studio-dev": studioDevnet } as const;
export type GenLayerNetwork = keyof typeof chains;
type GenLayerResolutionLookup = "attempt" | "legacy";
const bradburyGenesis = "0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4";
const admittedEvent = parseAbiItem("event NewTransaction(bytes32 indexed txId, address indexed recipient, address indexed activator)");
const createdEvent = parseAbiItem("event CreatedTransaction(bytes32 indexed txId, uint256 txSlot)");

export function genlayerNetwork(value = "studio-dev"): GenLayerNetwork {
  if (value === "bradbury" || value === "studionet" || value === "studio-dev") return value;
  throw new Error("Unsupported GenLayer network");
}

export function genlayerResolutionLookup(value = "legacy"): GenLayerResolutionLookup {
  if (value === "attempt" || value === "legacy") return value;
  throw new Error("Unsupported GenLayer resolution lookup. Choose attempt or legacy.");
}

function missingReceipt(error: unknown): boolean {
  return error instanceof Error && error.name === "TransactionReceiptNotFoundError";
}

const protocolHash = (value: string) => `0x${hash32(value)}` as ProtocolHash;
type Admission = { state: "pending" | "failed" } | { state: "admitted"; protocolId: string };

export class GenLayer {
  private readonly chain;
  private readonly account;
  private readonly consensus;
  private readonly client;
  private readonly evm;
  private verified = false;
  readonly address: Address;

  constructor(network: GenLayerNetwork, endpoint: string, address: string, key: Hex, private readonly resolutionLookup: GenLayerResolutionLookup = "legacy") {
    this.chain = chains[network];
    this.account = createAccount(key);
    this.address = getAddress(address);
    const consensus = this.chain.consensusMainContract?.address;
    if (!consensus) throw new Error("GenLayer consensus address is missing");
    this.consensus = consensus;
    this.client = createClient({ chain: this.chain, endpoint, account: this.account });
    this.evm = createPublicClient({ chain: this.chain, transport: http(endpoint, { timeout: 12_000, retryCount: 0 }) });
  }

  async prepareResolution(marketKey: string, terms: string, termsHash: string, attemptId: string): Promise<SignedTransaction> {
    await this.verifyNetwork();
    const fees = await this.transactionFees();
    return this.captureSigned((account) => this.client.writeContract({
      account, address: this.address, functionName: "resolve_market", args: [marketKey, terms, termsHash, attemptId], leaderOnly: false, fees,
    }));
  }

  async prepareDeployment(code: Uint8Array): Promise<SignedTransaction> {
    await this.verifyNetwork();
    const fees = await this.transactionFees();
    return this.captureSigned((account) => this.client.deployContract({ account, code, args: [], leaderOnly: false, fees }));
  }

  async prepareFinalization(protocolId: string): Promise<SignedTransaction> {
    await this.verifyNetwork();
    return this.captureSigned((account) => this.client.finalizeTransaction({ account, txId: protocolHash(protocolId) }));
  }

  async send(transaction: SignedTransaction): Promise<void> {
    await this.validateEnvelope(transaction);
    const sent = await this.evm.sendRawTransaction({ serializedTransaction: transaction.raw as TransactionSerialized });
    if (sent !== transaction.hash) throw new Error("GenLayer returned a different transaction hash");
  }

  async recoverEnvelope(transaction: SignedTransaction): Promise<TransactionRecovery> {
    const previous = await this.validateEnvelope(transaction);
    const height = await this.evm.getBlockNumber({ cacheTime: 0 });
    const confirmed = await this.evm.getTransactionCount({ address: this.account.address, blockNumber: height > 0n ? height - 1n : 0n });
    if (confirmed > previous.nonce) return { state: "advanced" } as const;
    try {
      const mined = await this.evm.getTransaction({ hash: `0x${hash32(transaction.hash)}` });
      if (mined.blockNumber !== null) return { state: "included" } as const;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TransactionNotFoundError") throw error;
    }
    if (previous.type !== "legacy" || previous.gasPrice === undefined || previous.gas === undefined) {
      throw new Error("Stale GenLayer envelope has an unsupported gas fee type");
    }
    const quote = await this.evm.getGasPrice();
    const bump = previous.gasPrice + previous.gasPrice / 4n + 1n;
    const raw = await this.account.signTransaction({
      chainId: this.chain.id, nonce: previous.nonce, type: "legacy", to: this.consensus, data: previous.data,
      value: previous.value, gas: previous.gas, gasPrice: quote > bump ? quote : bump,
    });
    return { state: "replacement", transaction: { raw, hash: keccak256(raw), nonce: previous.nonce } } as const;
  }

  private async validateEnvelope(transaction: SignedTransaction) {
    await this.verifyNetwork();
    const serializedTransaction = transaction.raw as TransactionSerialized;
    const envelope = parseTransaction(serializedTransaction);
    const signer = await recoverTransactionAddress({ serializedTransaction });
    if (envelope.chainId !== this.chain.id || envelope.nonce === undefined || envelope.nonce !== transaction.nonce
      || envelope.to?.toLowerCase() !== this.consensus.toLowerCase()
      || signer.toLowerCase() !== this.account.address.toLowerCase()
      || keccak256(serializedTransaction) !== transaction.hash) throw new Error("GenLayer signed transaction journal mismatch");
    return { ...envelope, nonce: envelope.nonce };
  }

  async envelope(transaction: Pick<SignedTransaction, "hash">) {
    await this.verifyNetwork();
    try {
      const receipt = await this.evm.getTransactionReceipt({ hash: `0x${hash32(transaction.hash)}` });
      if (receipt.transactionHash !== transaction.hash || receipt.to?.toLowerCase() !== this.consensus.toLowerCase()
        || receipt.from.toLowerCase() !== this.account.address.toLowerCase()) {
        throw new Error("GenLayer envelope receipt does not match the signed transaction");
      }
      return receipt;
    } catch (error) {
      if (missingReceipt(error)) return undefined;
      throw error;
    }
  }

  async admission(transaction: Pick<SignedTransaction, "hash">): Promise<Admission> {
    const receipt = await this.envelope(transaction);
    if (!receipt) return { state: "pending" };
    if (receipt.status !== "success") return { state: "failed" };
    if (this.chain.isStudio) return { state: "admitted", protocolId: hash32(transaction.hash) };
    const consensusLogs = receipt.logs.filter((log) => log.address.toLowerCase() === this.consensus.toLowerCase());
    const admissions = parseEventLogs({ abi: [admittedEvent], logs: consensusLogs, strict: true });
    if (admissions.length === 1 && admissions[0].args.recipient.toLowerCase() === this.address.toLowerCase()) {
      return { state: "admitted", protocolId: hash32(admissions[0].args.txId) };
    }
    if (admissions.length === 0) {
      const created = parseEventLogs({ abi: [createdEvent], logs: receipt.logs, strict: true });
      if (created.length === 1) return { state: "admitted", protocolId: hash32(created[0].args.txId) };
    }
    throw new Error("GenLayer consensus admission receipt is ambiguous");
  }

  async resolution(protocolId: string, marketKey: string, termsHash: string, attemptId: string) {
    await this.verifyNetwork();
    const hash = protocolHash(protocolId);
    const receipt = await this.client.getTransaction({ hash });
    if (receipt.lifecycle.state === "canceled") return { state: "failed" } as const;
    if (receipt.lifecycle.state !== "finalized") {
      if (receipt.lifecycle.state === "decided" && receipt.lifecycle.outcome !== "accepted") {
        if (this.chain.isStudio) return { state: "failed" } as const;
        const fact = await this.client.advanced.getTransactionLifecycle({ hash });
        if (!fact.decisionActive || fact.resolutionAction !== "Finalize") return { state: "failed" } as const;
        return { state: "pending", canFinalize: true } as const;
      }
      if (this.chain.isStudio) return { state: "pending", canFinalize: false } as const;
      const fact = await this.client.advanced.getTransactionLifecycle({ hash });
      return { state: "pending", canFinalize: fact.decisionActive && fact.resolutionAction === "Finalize" } as const;
    }
    // A finalized transaction without a successful return is terminal for the market.
    // It must not keep the worker polling an undetermined or discarded decision forever.
    if (receipt.txExecutionResult === undefined && !receipt.txExecutionResultName) return { state: "failed" } as const;
    if (!isSuccessful(receipt)) {
      const reverted = receipt.txExecutionResultName === "FINISHED_WITH_ERROR" || receipt.txExecutionResult === 2;
      return reverted ? { state: "reverted" } as const : { state: "failed" } as const;
    }
    const encoded = await this.client.readContract({
      address: this.address, transactionHashVariant: TransactionHashVariant.LATEST_FINAL,
      ...(this.resolutionLookup === "attempt" ? { functionName: "get_attempt", args: [marketKey, attemptId] }
        : { functionName: "get_resolution", args: [marketKey] }),
    });
    const resolution = verifyFinalResolution({
      state: receipt.lifecycle.state,
      sender: receipt.sender ?? receipt.from_address,
      recipient: receipt.recipient ?? receipt.to_address,
      succeeded: true,
    }, encoded, { marketKey, termsHash, attemptId, contract: this.address, signer: this.account.address });
    return resolution ? { state: "finalized", ...resolution } as const : { state: "pending", canFinalize: false } as const;
  }

  private async captureSigned(prepare: (account: ReturnType<typeof createAccount>) => Promise<unknown>): Promise<SignedTransaction> {
    let signed: SignedTransaction | undefined;
    const stopBeforeBroadcast = new Error("Transaction ready for journal");
    const signTransaction: typeof this.account.signTransaction = async (transaction, options) => {
      if (!Number.isSafeInteger(transaction.nonce)) throw new Error("GenLayer transaction nonce is invalid");
      const raw = await this.account.signTransaction(transaction, options);
      signed = { raw, hash: keccak256(raw), nonce: transaction.nonce };
      throw stopBeforeBroadcast;
    };
    try {
      await prepare({ ...this.account, signTransaction });
    } catch (error) {
      if (error === stopBeforeBroadcast && signed) return signed;
      throw error;
    }
    throw new Error("GenLayer SDK did not prepare a local signed transaction");
  }

  private async verifyNetwork(): Promise<void> {
    if (this.verified) return;
    if (await this.evm.getChainId() !== this.chain.id) throw new Error("GenLayer RPC chain ID mismatch");
    if (this.chain === testnetBradbury && (await this.evm.getBlock({ blockNumber: 0n })).hash !== bradburyGenesis) {
      throw new Error("GenLayer RPC is not the expected Bradbury network");
    }
    this.verified = true;
  }

  private async transactionFees(): Promise<TransactionFeeOptions> {
    let last: unknown;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const estimate = await this.client.estimateTransactionFees();
        if (estimate.policy.enabled && estimate.feeValue <= 0n) throw new Error("GenLayer returned a zero transaction fee");
        return {
          distribution: estimate.distribution,
          messageAllocations: estimate.messageAllocations,
          feeValue: estimate.feeValue,
        };
      } catch (error) {
        last = error;
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }
    throw last;
  }
}
