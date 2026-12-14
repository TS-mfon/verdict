import {
  Account, Address, BASE_FEE, Contract, Keypair, Networks, StrKey, Transaction, TransactionBuilder,
  rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import type { Hex } from "viem";
import { bytes32, newStellarRpc, stellarReceiptMatchesHash, u64, variant } from "../lib/stellar";
import { STELLAR_CCTP_MESSENGER, STELLAR_CCTP_TRANSMITTER, STELLAR_USDC, type BurnCommitment } from "./cctp-proof";
import { hash32, sha256, type Cursor, type Market, type MarketData, type Settlement, type SignedTransaction, type VaultEvent, type WithdrawalData } from "./journal";

const eventLimit = 200;
const topics = ["mkt_new", "mkt_set", "cctp_burn"].map((name) => [xdr.ScVal.scvSymbol(name).toXdr("base64"), "**"]);
const outcomes = { Yes: "YES", No: "NO", Void: "VOID" } as const;
const outcomeVariant = { YES: "Yes", NO: "No", VOID: "Void" } as const;

export function marketKey(vault: string, marketId: string): string {
  return `${sha256(Networks.TESTNET)}:${vault}:${marketId}`;
}

function fieldRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Stellar event data");
  return value as Record<string, unknown>;
}

function address(value: unknown): string {
  if (typeof value !== "string" || !(StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))) {
    throw new Error("Invalid address in Stellar vault event");
  }
  return value;
}

function hash(value: unknown): string {
  if (!(value instanceof Uint8Array) || value.length !== 32) throw new Error("Expected 32 bytes in Stellar vault event");
  return Buffer.from(value).toString("hex");
}

function time(value: unknown): number {
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error("Invalid timestamp in Stellar vault event");
  return seconds;
}

function nativeMarket(id: string, fields: Record<string, unknown>): MarketData {
  const kind = Array.isArray(fields.kind) ? fields.kind[0] : undefined;
  if (kind !== "Pooled" && kind !== "Amm") throw new Error("Invalid market kind in Stellar vault event");
  const market = {
    id, creator: address(fields.creator), kind, termsHash: hash(fields.terms_hash),
    closesAt: time(fields.closes_at), resolvesAt: time(fields.resolves_at), resolveBy: time(fields.resolve_by),
  } as const;
  if (market.closesAt > market.resolvesAt || market.resolvesAt >= market.resolveBy) throw new Error("Invalid market times in Stellar vault event");
  return market;
}

function nativeSettlement(fields: Record<string, unknown>): Settlement | undefined {
  if (fields.outcome == null) return undefined;
  const outcome: unknown = Array.isArray(fields.outcome) ? fields.outcome[0] : undefined;
  if (outcome !== "Yes" && outcome !== "No" && outcome !== "Void") throw new Error("Invalid Stellar settlement outcome");
  const genlayerTx = fields.genlayer_tx == null ? undefined : hash(fields.genlayer_tx);
  const evidenceHash = fields.evidence_hash == null ? undefined : hash(fields.evidence_hash);
  if (Boolean(genlayerTx) !== Boolean(evidenceHash) || (!genlayerTx && outcome !== "Void")) {
    throw new Error("Stellar settlement is missing its resolution proof");
  }
  return { outcome: outcomes[outcome], genlayerTx, evidenceHash };
}

export function decodeVaultEvent(event: { topic: xdr.ScVal[]; value: xdr.ScVal; txHash: string }): VaultEvent {
  const [head, first, second] = event.topic;
  if (head?.type !== "scvSymbol") throw new Error("Invalid Stellar event topic");
  const fields = fieldRecord(scValToNative(event.value));
  const txHash = hash32(event.txHash);
  if (head.value === "cctp_burn") {
    if (first?.type !== "scvAddress" || second?.type !== "scvBytes" || event.topic.length !== 3
      || typeof fields.amount !== "bigint" || typeof fields.max_fee !== "bigint"
      || typeof fields.destination_domain !== "number" || !Number.isInteger(fields.destination_domain)
      || fields.destination_domain < 0 || fields.destination_domain > 0xffffffff) throw new Error("Invalid Stellar CCTP burn event");
    return { kind: "withdrawal", data: {
      id: hash(scValToNative(second)), owner: address(scValToNative(first)), amount: String(fields.amount), maxFee: String(fields.max_fee),
      destinationDomain: fields.destination_domain, recipient: hash(fields.recipient), sourceTxHash: txHash,
    } };
  }
  if (first?.type !== "scvU64" || first.value === 0n || event.topic.length !== 2) throw new Error("Invalid Stellar market event ID");
  const data = nativeMarket(String(first.value), fields);
  if (head.value === "mkt_new") return { kind: "market", data: { ...data, sourceTxHash: txHash } };
  const settlement = nativeSettlement(fields);
  if (head.value !== "mkt_set" || !settlement) throw new Error("Invalid Stellar market settlement event");
  return { kind: "settlement", data, settlement: { ...settlement, settlementTx: txHash } };
}

function contractEvents(transaction: rpc.Api.GetSuccessfulTransactionResponse): xdr.ContractEvent[] {
  const events = transaction.events.contractEventsXdr.flat();
  if (events.length) return events;
  const meta = transaction.resultMetaXdr;
  if (meta.type === "v4") return meta.value.operations.flatMap((operation) => operation.events);
  return meta.type === "v3" ? meta.value.sorobanMeta?.events ?? [] : [];
}

function fromContract(event: xdr.ContractEvent, contract: string, symbol: string) {
  const selector = event.body.value.topics[0];
  return event.type.name === "contract" && event.contractId && StrKey.encodeContract(event.contractId.value) === contract
    && selector?.type === "scvSymbol" && selector.value === symbol;
}

function circleMessage(event: xdr.ContractEvent): string {
  const data = fieldRecord(scValToNative(event.body.value.data));
  if (!(data.message instanceof Uint8Array)) throw new Error("Circle Stellar message event is malformed");
  return `0x${Buffer.from(data.message).toString("hex")}`;
}

function nextEventCursor(page: rpc.Api.GetEventsResponse, ledger: number, saved?: string): Cursor {
  if (page.cursor === saved) throw new Error("Stellar RPC returned a stationary cursor");
  const last = page.events.at(-1);
  if (page.cursor && last?.id === page.cursor && last.ledger >= ledger && last.ledger <= page.latestLedger) {
    return { ledger: last.ledger, cursor: page.cursor };
  }
  // RPC's completed search window ends at the max transaction, operation, and event index of the last scanned ledger.
  const rangeEnd = /^(\d{19})-4294967295$/.exec(page.cursor);
  const position = rangeEnd ? BigInt(rangeEnd[1]) : 0n;
  const scannedLedger = Number(position >> 32n);
  if ((position & 0xffff_ffffn) !== 0xffff_ffffn || scannedLedger < ledger || scannedLedger > page.latestLedger
    || (last && last.ledger > scannedLedger)) throw new Error("Stellar RPC returned an invalid event cursor");
  return { ledger: scannedLedger + 1 };
}

export class Stellar {
  private readonly client;
  private readonly archive;
  private readonly key;
  private readonly vaultContract;
  private readonly verified = new WeakSet<rpc.Server>();
  readonly vault: string;

  constructor(vault: string, endpoint: string, secret: string, archiveEndpoint?: string) {
    if (!StrKey.isValidContract(vault)) throw new Error("NEXT_PUBLIC_STELLAR_VAULT must be a Stellar contract address");
    this.vault = vault;
    this.vaultContract = new Contract(vault);
    this.client = newStellarRpc(endpoint);
    this.archive = archiveEndpoint && archiveEndpoint !== endpoint ? newStellarRpc(archiveEndpoint) : undefined;
    this.key = Keypair.fromSecret(secret);
  }

  async scan(saved: Cursor | undefined, startLedger: number | undefined) {
    await this.verifyNetwork();
    const primary = await this.client.getHealth();
    const ledger = saved?.ledger ?? startLedger ?? primary.oldestLedger;
    if (ledger > primary.latestLedger) return undefined;
    const client = ledger < primary.oldestLedger ? this.archive : this.client;
    if (!client) throw new Error("Stellar event cursor is older than RPC history");
    await this.verifyNetwork(client);
    const health = client === this.client ? primary : await client.getHealth();
    if (ledger < health.oldestLedger || ledger > health.latestLedger) throw new Error("Stellar archive does not cover the event cursor");
    const common = { filters: [{ type: "contract" as const, contractIds: [this.vault], topics }], limit: eventLimit };
    const page = await client.getEvents(saved?.cursor ? { ...common, cursor: saved.cursor } : { ...common, startLedger: ledger });
    if (page.oldestLedger > ledger) throw new Error("Stellar RPC pruned required history while reading the event page");
    const events = page.events.map((event) => {
      if (event.contractId?.contractId() !== this.vault || event.type !== "contract" || event.inSuccessfulContractCall === false) {
        throw new Error("Stellar event does not come from a successful configured vault call");
      }
      return decodeVaultEvent(event);
    });
    return { events, cursor: nextEventCursor(page, ledger, saved?.cursor) };
  }

  async ledgerTime(): Promise<number> {
    await this.verifyNetwork();
    const health: rpc.Api.GetHealthResponse & { latestLedgerCloseTime?: string } = await this.client.getHealth();
    return time(health.latestLedgerCloseTime ?? (await this.client.getLatestLedger()).closeTime);
  }

  async market(id: string): Promise<{ data: MarketData; settlement?: Settlement }> {
    await this.verifyNetwork();
    const operation = this.vaultContract.call("market", u64(id));
    const draft = this.transaction(new Account(this.key.publicKey(), "0"), operation, Math.floor(Date.now() / 1000) + 120);
    const simulation = await this.client.simulateTransaction(draft);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) throw new Error("Stellar could not verify the current market state");
    const fields = fieldRecord(scValToNative(simulation.result.retval));
    return { data: nativeMarket(id, fields), settlement: nativeSettlement(fields) };
  }

  async prepareSettlement(market: Market, ledgerTime: number): Promise<SignedTransaction> {
    const expiresAt = Math.min(ledgerTime + 180, market.resolveBy - 1);
    if (expiresAt <= ledgerTime) throw new Error("The Stellar market deadline has arrived");
    return this.prepareRelayer(this.settlementOperation(market), expiresAt, "settlement");
  }

  async prepareVoid(market: Market, ledgerTime: number): Promise<SignedTransaction> {
    return this.prepareRelayer(this.vaultContract.call("void_expired", u64(market.id)), ledgerTime + 180, "refund");
  }

  private async prepareRelayer(operation: xdr.Operation, expiresAt: number, label: string): Promise<SignedTransaction> {
    await this.verifyNetwork();
    const account = await this.client.getAccount(this.key.publicKey());
    const draft = this.transaction(account, operation, expiresAt);
    const sim = await this.client.simulateTransaction(draft);
    if (!rpc.Api.isSimulationSuccess(sim) || rpc.Api.isSimulationRestore(sim) || !sim.result
      || sim.result.auth.some((entry) => entry.credentials.type !== "sorobanCredentialsSourceAccount")) {
      throw new Error(`Stellar could not authorize the ${label} with the configured relayer`);
    }
    const tx = rpc.assembleTransaction(draft, sim).build();
    tx.sign(this.key);
    return { raw: tx.toXDR(), hash: Buffer.from(tx.hash()).toString("hex"), expiresAt };
  }

  async sendSettlement(market: Market, saved: SignedTransaction): Promise<void> {
    return this.sendRelayer(this.settlementOperation(market), saved, "settlement");
  }

  async sendVoid(market: Market, saved: SignedTransaction): Promise<void> {
    return this.sendRelayer(this.vaultContract.call("void_expired", u64(market.id)), saved, "refund");
  }

  private async sendRelayer(operation: xdr.Operation, saved: SignedTransaction, label: string): Promise<void> {
    await this.verifyNetwork();
    const tx = TransactionBuilder.fromXDR(saved.raw, Networks.TESTNET);
    const signedOperation = tx instanceof Transaction ? tx.operations[0] : undefined;
    const expected = operation.body.value;
    if (!(tx instanceof Transaction) || tx.source !== this.key.publicKey() || tx.operations.length !== 1
      || signedOperation?.type !== "invokeHostFunction" || !expected || !("hostFunction" in expected)
      || !Buffer.from(signedOperation.func.toXdr()).equals(Buffer.from(expected.hostFunction.toXdr()))
      || Buffer.from(tx.hash()).toString("hex") !== saved.hash) throw new Error(`Stellar ${label} journal mismatch`);
    const response = await this.client.sendTransaction(tx);
    if (hash32(response.hash) !== saved.hash) throw new Error(`Stellar returned a different ${label} hash`);
    if (response.status === "ERROR" || response.status === "TRY_AGAIN_LATER") throw new Error(`Stellar did not admit the signed ${label}`);
  }

  async settlementReceipt(market: Market, tx: SignedTransaction): Promise<Settlement | "failed" | undefined> {
    const receipt = await this.transactionReceipt(tx.hash);
    if (receipt.status === "NOT_FOUND") return undefined;
    if (!stellarReceiptMatchesHash(receipt, tx.hash)) throw new Error("Stellar returned a different settlement receipt");
    if (receipt.status === "FAILED") return "failed";
    return this.settlementFromEvents(market, receipt);
  }

  async voidReceipt(market: Market, tx: SignedTransaction): Promise<Settlement | "failed" | undefined> {
    const receipt = await this.transactionReceipt(tx.hash);
    if (receipt.status === "NOT_FOUND") return undefined;
    if (!stellarReceiptMatchesHash(receipt, tx.hash)) throw new Error("Stellar returned a different refund receipt");
    if (receipt.status === "FAILED") return "failed";
    return this.settlementFromEvents(market, receipt, { outcome: "VOID" });
  }

  burnCommitment(withdrawal: WithdrawalData): BurnCommitment {
    const wireAddress = (contract: string) => `0x${Buffer.from(StrKey.decodeContract(contract)).toString("hex")}` as Hex;
    return { ...withdrawal, stellarMessenger: wireAddress(STELLAR_CCTP_MESSENGER), stellarUsdc: wireAddress(STELLAR_USDC), vault: wireAddress(this.vault) };
  }

  async sourceMessages(withdrawal: WithdrawalData): Promise<string[]> {
    const receipt = await this.transactionReceipt(withdrawal.sourceTxHash);
    if (receipt.status !== "SUCCESS" || !stellarReceiptMatchesHash(receipt, withdrawal.sourceTxHash)) {
      throw new Error("Stellar burn receipt is unavailable");
    }
    const events = contractEvents(receipt);
    const burns = events.filter((event) => fromContract(event, this.vault, "cctp_burn")).map((event) =>
      decodeVaultEvent({ topic: event.body.value.topics, value: event.body.value.data, txHash: receipt.txHash }));
    const exact = burns.filter((event) => event.kind === "withdrawal"
      && Object.keys(event.data).every((key) => event.data[key as keyof WithdrawalData] === withdrawal[key as keyof WithdrawalData]));
    if (exact.length !== 1) throw new Error("Stellar receipt does not prove the authorized vault burn");
    return events.filter((event) => fromContract(event, STELLAR_CCTP_TRANSMITTER, "message_sent")).map(circleMessage);
  }

  private async transactionReceipt(hash: string) {
    await this.verifyNetwork();
    const id = hash32(hash);
    const receipt = await this.client.getTransaction(id);
    if (receipt.status !== "NOT_FOUND" || !this.archive) return receipt;
    await this.verifyNetwork(this.archive);
    return this.archive.getTransaction(id);
  }

  private settlementFromEvents(market: Market, receipt: rpc.Api.GetSuccessfulTransactionResponse, proof: Partial<Settlement> | undefined = market.resolution): Settlement {
    const events = contractEvents(receipt).filter((event) => fromContract(event, this.vault, "mkt_set"));
    const [result] = events.map((event) => decodeVaultEvent({ topic: event.body.value.topics, value: event.body.value.data, txHash: receipt.txHash }));
    if (events.length !== 1 || result?.kind !== "settlement" || result.data.id !== market.id || result.data.termsHash !== market.termsHash
      || result.settlement.genlayerTx !== proof?.genlayerTx || result.settlement.outcome !== proof?.outcome
      || result.settlement.evidenceHash !== proof?.evidenceHash) throw new Error("Stellar receipt does not prove the expected market settlement");
    const settlement: Settlement = { outcome: result.settlement.outcome };
    if (result.settlement.genlayerTx) settlement.genlayerTx = result.settlement.genlayerTx;
    if (result.settlement.evidenceHash) settlement.evidenceHash = result.settlement.evidenceHash;
    if (result.settlement.settlementTx) settlement.settlementTx = result.settlement.settlementTx;
    return settlement;
  }

  private settlementOperation(market: Market) {
    const result = market.resolution;
    if (!result) throw new Error("Missing finalized outcome for Stellar settlement");
    return this.vaultContract.call("settle_market", u64(market.id), bytes32(market.termsHash), variant(outcomeVariant[result.outcome]),
      bytes32(result.genlayerTx), bytes32(result.evidenceHash));
  }

  private transaction(account: Account, operation: xdr.Operation, expiresAt: number) {
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(operation).setTimebounds(0, expiresAt).build();
  }

  private async verifyNetwork(client = this.client): Promise<void> {
    if (this.verified.has(client)) return;
    if ((await client.getNetwork()).passphrase !== Networks.TESTNET) throw new Error("Worker requires Stellar Testnet RPC");
    this.verified.add(client);
  }
}
