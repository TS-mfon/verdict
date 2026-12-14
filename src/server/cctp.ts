import {
  createPublicClient, createWalletClient, encodeFunctionData, http, keccak256, parseTransaction, recoverTransactionAddress,
  type Chain, type Hex, type TransactionSerialized,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrumSepolia, baseSepolia } from "viem/chains";
import { destinationRoute, STELLAR_DOMAIN, transmitterAbi, verifyDestinationReceipt, type AttestationProof } from "./cctp-proof";
import { hash32, type SignedTransaction, type TransactionRecovery } from "./journal";

const mintScanSpan = 1999n;

function replacementFee(quoted: bigint, previous: bigint): bigint {
  const minimum = previous + previous / 4n + 1n;
  return quoted > minimum ? quoted : minimum;
}

export async function irisMessages(sourceHash: string, fetcher: typeof fetch = fetch) {
  const normalized = hash32(sourceHash);
  const url = `https://iris-api-sandbox.circle.com/v2/messages/${STELLAR_DOMAIN}?transactionHash=${normalized}`;
  const response = await fetcher(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(12_000) });
  if (response.status === 404) return [];
  if (!response.ok || !response.body) throw new Error("Circle attestation service is temporarily unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    size += item.value.byteLength;
    if (size > 262_144) {
      await reader.cancel();
      throw new Error("Circle attestation response exceeded its size limit");
    }
    chunks.push(item.value);
  }
  const decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as {
    sourceTxHash?: string;
    messages?: { status?: unknown; cctpVersion?: unknown; message?: unknown; attestation?: unknown }[];
  };
  if (!decoded || !Array.isArray(decoded.messages) || decoded.messages.length > 32
    || decoded.messages.some((item) => !item || typeof item !== "object")
    || (decoded.sourceTxHash !== undefined && hash32(decoded.sourceTxHash) !== normalized)) {
    throw new Error("Circle response does not match the Stellar burn transaction");
  }
  return decoded.messages;
}

export class EvmDestination {
  private readonly route;
  private readonly publicClient;
  private readonly wallet;
  private readonly account;
  private verified = false;

  constructor(domain: number, endpoint: string, key: Hex) {
    this.route = destinationRoute(domain);
    const chain = (domain === 3 ? arbitrumSepolia : baseSepolia) as Chain;
    this.account = privateKeyToAccount(key);
    this.publicClient = createPublicClient({ chain, transport: http(endpoint, { timeout: 12_000, retryCount: 0 }) });
    this.wallet = createWalletClient({ chain, account: this.account, transport: http(endpoint, { timeout: 12_000, retryCount: 0 }) });
  }

  async nonceUsed(proof: AttestationProof): Promise<boolean> {
    await this.verifyNetwork();
    return (await this.publicClient.readContract({
      address: this.route.transmitter, abi: transmitterAbi, functionName: "usedNonces", args: [proof.nonce],
    })) !== 0n;
  }

  async prepareMint(proof: AttestationProof, minimumNonce = 0): Promise<SignedTransaction | undefined> {
    await this.verifyNetwork();
    const nonce = await this.publicClient.getTransactionCount({ address: this.account.address, blockTag: "pending" });
    if (nonce < minimumNonce) return undefined;
    const transaction = await this.wallet.prepareTransactionRequest({ to: this.route.transmitter, data: this.calldata(proof), nonce });
    const raw = await this.wallet.signTransaction(transaction);
    return { raw, hash: keccak256(raw), nonce };
  }

  async sendMint(proof: AttestationProof, signed: SignedTransaction): Promise<void> {
    await this.validateSignedMint(proof, signed);
    const hash = await this.wallet.sendRawTransaction({ serializedTransaction: signed.raw as TransactionSerialized });
    if (hash !== signed.hash) throw new Error("Destination RPC returned a different mint transaction hash");
  }

  async recoverMint(proof: AttestationProof, signed: SignedTransaction): Promise<TransactionRecovery> {
    const transaction = await this.validateSignedMint(proof, signed);
    const confirmed = await this.publicClient.getTransactionCount({ address: this.account.address, blockTag: "finalized" });
    if (confirmed > transaction.nonce) return { state: "advanced" } as const;
    try {
      const hash = `0x${hash32(signed.hash)}` as const;
      const observed = await this.publicClient.getTransaction({ hash });
      if (observed.hash === hash && observed.blockNumber !== null && await this.isCanonicalBlock(observed.blockNumber, observed.blockHash)) {
        return { state: "included" } as const;
      }
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TransactionNotFoundError") throw error;
    }
    const call = {
      chainId: this.route.chainId, nonce: transaction.nonce, gas: transaction.gas,
      to: this.route.transmitter, data: this.calldata(proof),
    };
    let raw: Hex;
    if (transaction.type === "legacy" && transaction.gasPrice !== undefined) {
      const quote = await this.publicClient.estimateFeesPerGas({ type: "legacy" });
      raw = await this.account.signTransaction({ ...call, type: "legacy", gasPrice: replacementFee(quote.gasPrice, transaction.gasPrice) });
    } else if (transaction.type === "eip1559" && transaction.maxFeePerGas !== undefined && transaction.maxPriorityFeePerGas !== undefined) {
      const quote = await this.publicClient.estimateFeesPerGas({ type: "eip1559" });
      const maxPriorityFeePerGas = replacementFee(quote.maxPriorityFeePerGas, transaction.maxPriorityFeePerGas);
      const minimumMaxFee = replacementFee(quote.maxFeePerGas, transaction.maxFeePerGas);
      const maxFeePerGas = minimumMaxFee > maxPriorityFeePerGas ? minimumMaxFee : maxPriorityFeePerGas;
      raw = await this.account.signTransaction({ ...call, type: "eip1559", maxFeePerGas, maxPriorityFeePerGas });
    } else {
      throw new Error("Stale destination mint has an unsupported transaction fee type");
    }
    return { state: "replacement", transaction: { raw, hash: keccak256(raw), nonce: transaction.nonce } } as const;
  }

  private async validateSignedMint(proof: AttestationProof, signed: SignedTransaction) {
    await this.verifyNetwork();
    const serializedTransaction = signed.raw as TransactionSerialized;
    const transaction = parseTransaction(serializedTransaction);
    if (transaction.chainId !== this.route.chainId || transaction.nonce === undefined || transaction.nonce !== signed.nonce || transaction.gas === undefined
      || transaction.to?.toLowerCase() !== this.route.transmitter.toLowerCase() || transaction.data !== this.calldata(proof)
      || (transaction.value ?? 0n) !== 0n || keccak256(serializedTransaction) !== signed.hash
      || (await recoverTransactionAddress({ serializedTransaction })).toLowerCase() !== this.account.address.toLowerCase()) {
      throw new Error("Destination mint journal does not match the verified CCTP attestation");
    }
    return { ...transaction, nonce: transaction.nonce, gas: transaction.gas };
  }

  async receipt(proof: AttestationProof, hash: string) {
    await this.verifyNetwork();
    const transactionHash = `0x${hash32(hash)}` as Hex;
    try {
      const receipt = await this.publicClient.getTransactionReceipt({ hash: transactionHash });
      if (receipt.transactionHash !== transactionHash) throw new Error("Destination RPC returned a different mint receipt");
      if (!await this.isCanonicalBlock(receipt.blockNumber, receipt.blockHash)) return { state: "pending" } as const;
      const finalized = await this.publicClient.getBlock({ blockTag: "finalized" });
      if (typeof finalized.number !== "bigint" || !finalized.hash) throw new Error("Destination RPC omitted the finalized block");
      if (receipt.blockNumber > finalized.number) return { state: "confirming" } as const;
      if (receipt.blockNumber === finalized.number && receipt.blockHash !== finalized.hash) return { state: "pending" } as const;
      if (receipt.status === "reverted") return { state: "failed" } as const;
      return { state: "minted", hash: verifyDestinationReceipt(receipt, proof, this.route) } as const;
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionReceiptNotFoundError") return { state: "pending" } as const;
      throw error;
    }
  }

  private async isCanonicalBlock(blockNumber: bigint, blockHash: Hex | null): Promise<boolean> {
    if (!blockHash) return false;
    try {
      const block = await this.publicClient.getBlock({ blockNumber });
      return block.number === blockNumber && block.hash === blockHash;
    } catch (error) {
      if (error instanceof Error && error.name === "BlockNotFoundError") return false;
      throw error;
    }
  }

  async findMint(proof: AttestationProof, cursor?: string) {
    await this.verifyNetwork();
    const latest = await this.publicClient.getBlockNumber({ cacheTime: 0 });
    const requested = cursor === undefined ? latest : BigInt(cursor);
    const toBlock = requested < latest ? requested : latest;
    if (toBlock < latest) {
      const recentFrom = latest - mintScanSpan;
      const from = recentFrom > toBlock ? recentFrom : toBlock + 1n;
      const hash = await this.mintInRange(proof, from, latest);
      if (hash) return { hash };
    }
    const fromBlock = toBlock > mintScanSpan ? toBlock - mintScanSpan : 0n;
    const hash = await this.mintInRange(proof, fromBlock, toBlock);
    return hash ? { hash } : { scanTo: fromBlock === 0n ? undefined : String(fromBlock - 1n) };
  }

  private async mintInRange(proof: AttestationProof, fromBlock: bigint, toBlock: bigint) {
    const events = await this.publicClient.getLogs({
      address: this.route.transmitter, event: transmitterAbi[3], args: { nonce: proof.nonce }, fromBlock, toBlock, strict: true,
    });
    const matches = events.filter((event) => !event.removed && event.transactionHash);
    if (matches.length > 1) throw new Error("Destination returned multiple events for an already used CCTP nonce");
    return matches[0]?.transactionHash ?? undefined;
  }

  private calldata(proof: AttestationProof) {
    return encodeFunctionData({ abi: transmitterAbi, functionName: "receiveMessage", args: [proof.message, proof.attestation] });
  }

  private async verifyNetwork(): Promise<void> {
    if (this.verified) return;
    if (await this.publicClient.getChainId() !== this.route.chainId) throw new Error("CCTP destination RPC chain ID mismatch");
    const domain = await this.publicClient.readContract({ address: this.route.transmitter, abi: transmitterAbi, functionName: "localDomain" });
    if (domain !== this.route.domain) throw new Error("CCTP destination transmitter domain mismatch");
    this.verified = true;
  }
}
