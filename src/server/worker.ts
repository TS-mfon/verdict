import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import type { Hex } from "viem";
import { canonicalTerms, parseTerms } from "../lib/terms";
import { EvmDestination, irisMessages } from "./cctp";
import { selectAttestation, verifySourceMessage, type AttestationProof } from "./cctp-proof";
import { GenLayer, genlayerNetwork, genlayerResolutionLookup } from "./genlayer";
import { Journal, hash32, sha256, withdrawalKey, type Market, type Settlement, type Withdrawal } from "./journal";
import { asJournalStore, openJournal, type JournalStore } from "./journal-store";
import { marketKey, Stellar } from "./stellar";

const leaseMs = 60_000;
const retryMs = 20_000;
const unresolvedSourceRetryMs = 30_000;
const pollMs = 5_000;
const settlePollMs = 3_000;
const maxTermsBytes = 65_536;
const transactionRecoveryAgeMs = 120_000;
const maxWithdrawalsPerTick = 32;
const closeWakePaddingMs = 3_000;
const resolutionRevertRetryMs = 10_000;
const maxResolutionReverts = 5;
export const defaultSettleBudgetMs = 270_000;
export const defaultWatchHorizonMs = 360_000;
export const defaultWatchBudgetMs = 600_000;

export class WorkerLeaseError extends Error {
  constructor() {
    super("Another worker is scanning the Stellar journal");
    this.name = "WorkerLeaseError";
  }
}

export type TickDueMarket = { id: string; retryAt?: number };
export type TickSummary = {
  skipped: boolean;
  ledgerAt?: number;
  due: TickDueMarket[];
  nextResolveAt?: number;
};
export type WorkerSleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;
export type SettleWindowResult = { complete: boolean; due: number; ticks: number; nextRetryAt?: number };

const defaultSleep: WorkerSleep = async (milliseconds, signal) => {
  try {
    await setTimeout(milliseconds, undefined, { signal });
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
};

function actionable(market: Market, ledgerAt: number) {
  return market.state !== "SETTLED" && !(market.state === "UNDETERMINED" && market.resolveBy > ledgerAt);
}

// Keep retries inside the five-minute review window fast, then back off so a
// source that takes hours to finalize cannot flood GenLayer with new attempts.
function pendingRetryMs(checks: number) {
  if (checks <= 3) return unresolvedSourceRetryMs;
  if (checks === 4) return 60_000;
  if (checks === 5) return 120_000;
  if (checks === 6) return 240_000;
  return 300_000;
}

type Destination = Pick<EvmDestination, "nonceUsed" | "prepareMint" | "sendMint" | "receipt" | "findMint" | "recoverMint">;
type ResolutionAttempt = NonNullable<Market["attempt"]>;
type WithdrawalPass = {
  nonceOwners: Map<string, string>;
  minimumNonce: Map<number, number>;
  unknownMintNonce: Set<number>;
};

export interface WorkerDependencies {
  stellar: Pick<Stellar, "vault" | "scan" | "ledgerTime" | "market" | "prepareSettlement" | "settlementReceipt" | "sendSettlement"
    | "prepareVoid" | "voidReceipt" | "sendVoid" | "sourceMessages" | "burnCommitment">;
  genlayer: Pick<GenLayer, "prepareResolution" | "admission" | "resolution" | "send" | "prepareFinalization" | "envelope" | "recoverEnvelope">;
  destinations: ReadonlyMap<number, Destination>;
  fetchIris?: typeof irisMessages;
  startLedger?: number;
  now?: () => number;
  log?: (message: string) => void;
}

function message(error: unknown): string {
  const detail = error && typeof error === "object" && "message" in error ? error.message : undefined;
  if (typeof detail !== "string") return "Unexpected worker failure";
  return detail.split("\n", 1)[0]
    .replace(/https?:\/\/\S+/gi, "[RPC URL]")
    .replace(/\bS[A-Z2-7]{55}\b/g, "[stellar secret]")
    .replace(/(?:0x)?[\da-f]{64,}/gi, "[transaction data]")
    .slice(0, 220);
}

export class PredictionWorker {
  private readonly now;
  private readonly log;
  private readonly journal: JournalStore;

  constructor(journal: Journal | JournalStore, private readonly dependencies: WorkerDependencies) {
    this.journal = asJournalStore(journal);
    this.now = dependencies.now ?? Date.now;
    this.log = dependencies.log ?? console.error;
  }

  async tick({ requireScan = false, withdrawals = true } = {}): Promise<TickSummary> {
    const lease = await this.journal.acquireLease(this.now(), leaseMs);
    if (!lease) {
      if (requireScan) throw new WorkerLeaseError();
      return { skipped: true, due: [] };
    }
    const renew = () => this.journal.renewLease(lease, this.now(), leaseMs);
    try {
      await this.scan(renew, requireScan);
      let ledgerAt: number | undefined;
      let due: TickDueMarket[] = [];
      let nextResolveAt: number | undefined;
      const unsettled = (await this.journal.markets()).filter((market) => market.state !== "SETTLED");
      if (unsettled.length) {
        ledgerAt = await this.dependencies.stellar.ledgerTime();
        await renew();
        const now = this.now();
        // Settle closed markets before touching any withdrawal. An outbound
        // bridge backlog must never push a market past its review deadline.
        for (const market of unsettled) {
          if (market.resolvesAt > ledgerAt || !actionable(market, ledgerAt) || (market.retryAt ?? 0) > now) continue;
          await this.runMarket(market, ledgerAt, renew);
        }
        const remaining = await this.journal.markets();
        due = remaining
          .filter((market) => market.resolvesAt <= ledgerAt! && actionable(market, ledgerAt!) && market.state !== "AWAITING_TERMS")
          .map((market) => ({ id: market.id, ...(market.retryAt === undefined ? {} : { retryAt: market.retryAt }) }));
        nextResolveAt = remaining
          .filter((market) => actionable(market, ledgerAt!) && market.resolvesAt > ledgerAt!)
          .reduce<number | undefined>((next, market) => next === undefined || market.resolvesAt < next ? market.resolvesAt : next, undefined);
      }
      if (withdrawals) {
        const rows = await this.journal.withdrawals();
        const pass = withdrawalPass(rows);
        // Bound one Actions pass so a backlog cannot run into the workflow timeout.
        for (const withdrawal of rows.slice(0, maxWithdrawalsPerTick)) {
          if ((withdrawal.state === "MINTED" && withdrawal.destinationFinalized) || (withdrawal.retryAt ?? 0) > this.now()) continue;
          await this.runWithdrawal(withdrawal, renew, pass);
        }
      }
      return { skipped: false, ...(ledgerAt === undefined ? {} : { ledgerAt }), due, ...(nextResolveAt === undefined ? {} : { nextResolveAt }) };
    } finally {
      await this.journal.releaseLease(lease);
    }
  }

  /**
   * Stay inside one runner while a closed market moves through GenLayer
   * admission, finalization, Stellar settlement, and receipt verification.
   * The loop wakes as soon as a retry timer or GenLayer vote advances, so the
   * whole resolution does not need a new GitHub Actions run per step.
   */
  async settleWindow(options: {
    deadline: number; signal?: AbortSignal; pollMs?: number; requireScan?: boolean; sleep?: WorkerSleep; first?: TickSummary;
  }): Promise<SettleWindowResult> {
    const sleep = options.sleep ?? defaultSleep;
    const poll = options.pollMs ?? settlePollMs;
    let first = options.first;
    let ticks = 0;
    let nextRetryAt: number | undefined;
    let scanRequired = !!options.requireScan;
    while (!options.signal?.aborted) {
      let result: TickSummary;
      try {
        result = first ?? await this.tick({ requireScan: scanRequired, withdrawals: ticks === 0 });
      } catch (error) {
        if (ticks === 0 && !(error instanceof WorkerLeaseError)) throw error;
        if (error instanceof WorkerLeaseError) {
          if (this.now() >= options.deadline) break;
          await sleep(Math.min(poll, Math.max(1, options.deadline - this.now())), options.signal);
          continue;
        }
        this.log(`Settlement loop: ${message(error)}`);
        if (this.now() >= options.deadline) break;
        await sleep(Math.min(poll, Math.max(1, options.deadline - this.now())), options.signal);
        ticks += 1;
        continue;
      }
      first = undefined;
      if (!result.skipped) scanRequired = false;
      ticks += 1;
      if (result.skipped) {
        if (this.now() >= options.deadline) break;
        await sleep(Math.min(poll, Math.max(1, options.deadline - this.now())), options.signal);
        continue;
      }
      if (!result.due.length) return { complete: true, due: 0, ticks };
      const now = this.now();
      if (now >= options.deadline) break;
      const remaining = options.deadline - now;
      const waitingOnTimer = result.due.every((item) => item.retryAt !== undefined && item.retryAt > now);
      const earliest = Math.min(...result.due.map((item) => item.retryAt ?? now));
      nextRetryAt = waitingOnTimer ? earliest : undefined;
      if (waitingOnTimer && earliest >= options.deadline) break;
      const delay = waitingOnTimer ? Math.min(earliest - now, remaining) : Math.min(poll, remaining);
      await sleep(Math.max(1, delay), options.signal);
    }
    return { complete: false, due: 1, ticks, ...(nextRetryAt === undefined ? {} : { nextRetryAt }) };
  }

  /**
   * Scheduled close watcher. It holds no lease while waiting, so a dispatch
   * wake can settle immediately; when the next market reaches its resolution
   * time it settles the full lifecycle in this same runner.
   */
  async watchWindow(options: {
    deadline: number; horizonMs?: number; settleBudgetMs?: number; signal?: AbortSignal; sleep?: WorkerSleep; requireScan?: boolean;
  }): Promise<{ handled: number; due: number }> {
    const sleep = options.sleep ?? defaultSleep;
    const horizon = options.horizonMs ?? defaultWatchHorizonMs;
    const settleBudget = options.settleBudgetMs ?? defaultSettleBudgetMs;
    let handled = 0;
    let retryPending = false;
    let first = true;
    while (!options.signal?.aborted) {
      const remaining = options.deadline - this.now();
      if (remaining <= 0) return { handled, due: 1 };
      let tick: TickSummary;
      try {
        tick = await this.tick({ requireScan: first && !!options.requireScan });
      } catch (error) {
        if (error instanceof WorkerLeaseError) {
          if (this.now() >= options.deadline) return { handled, due: 1 };
          await sleep(Math.min(pollMs, Math.max(1, options.deadline - this.now())), options.signal);
          continue;
        }
        if (first) throw error;
        first = false;
        this.log(`Close watcher: ${message(error)}`);
        await sleep(Math.min(pollMs, Math.max(1, remaining)), options.signal);
        continue;
      }
      first = false;
      if (tick.skipped) {
        await sleep(Math.min(pollMs, Math.max(1, options.deadline - this.now())), options.signal);
        continue;
      }
      if (tick.due.length) {
        retryPending = false;
        const settleDeadline = Math.min(options.deadline, this.now() + settleBudget);
        const result = await this.settleWindow({ deadline: settleDeadline, signal: options.signal, sleep, first: tick });
        if (result.complete) {
          handled += 1;
          continue;
        }
        const now = this.now();
        if (result.nextRetryAt !== undefined && result.nextRetryAt > now && result.nextRetryAt < options.deadline) {
          await sleep(Math.min(result.nextRetryAt - now, options.deadline - now), options.signal);
          retryPending = true;
          continue;
        }
        if (now < options.deadline) {
          retryPending = true;
          await sleep(Math.min(pollMs, Math.max(1, options.deadline - now)), options.signal);
          continue;
        }
        return { handled, due: result.due };
      }
      if (retryPending) {
        handled += 1;
        retryPending = false;
      }
      if (tick.nextResolveAt === undefined) return { handled, due: 0 };
      const nowSeconds = tick.ledgerAt ?? Math.floor(this.now() / 1_000);
      const waitMs = Math.max(1, (tick.nextResolveAt - nowSeconds) * 1_000 + closeWakePaddingMs);
      if (waitMs > horizon || this.now() + waitMs >= options.deadline) return { handled, due: 0 };
      await sleep(waitMs, options.signal);
    }
    return { handled, due: 1 };
  }

  private async scan(renew: () => Promise<void>, requireScan: boolean) {
    try {
      const result = await this.dependencies.stellar.scan(await this.journal.getCursor(), this.dependencies.startLedger);
      await renew();
      if (result) await this.journal.ingest(result.events, result.cursor);
    } catch (error) {
      if (requireScan) throw error;
      await renew();
      this.log(`Stellar event scan: ${message(error)}`);
    }
  }

  private async runMarket(market: Market, ledgerTime: number, renew: () => Promise<void>) {
    try {
      await this.reconcileMarket(market, ledgerTime, renew);
    } catch (error) {
      await renew();
      await this.journal.updateMarket(market.id, { error: message(error), retryAt: this.now() + retryMs });
      this.log(`Market ${market.id}: ${message(error)}`);
    }
  }

  private async reconcileMarket(market: Market, ledgerTime: number, renew: () => Promise<void>) {
    const current = await this.dependencies.stellar.market(market.id);
    const data = current.data;
    if (data.creator !== market.creator || data.kind !== market.kind || data.termsHash !== market.termsHash
      || data.closesAt !== market.closesAt || data.resolvesAt !== market.resolvesAt || data.resolveBy !== market.resolveBy) {
      throw new Error("Live Stellar market does not match the indexed market commitment");
    }
    await renew();
    if (current.settlement) {
      if (market.settlement && market.resolution?.genlayerTx === current.settlement.genlayerTx) {
        const receipt = await this.dependencies.stellar.settlementReceipt(market, market.settlement);
        if (receipt && receipt !== "failed") return await this.finishMarket(market, receipt, renew);
      }
      return await this.finishMarket(market, current.settlement, renew);
    }
    if (ledgerTime >= market.resolveBy) {
      if (market.settlement && market.resolution) {
        const receipt = await this.dependencies.stellar.settlementReceipt(market, market.settlement);
        if (receipt && receipt !== "failed") return await this.finishMarket(market, receipt, renew);
      }
      await renew();
      return this.reconcileVoid(market, ledgerTime, renew);
    }
    if (market.state === "UNDETERMINED") return;
    if (market.resolution) return this.reconcileSettlement(market, ledgerTime, renew);
    const terms = await this.journal.getTerms(market.termsHash);
    if (!terms) {
      await this.journal.updateMarket(market.id, { state: "AWAITING_TERMS", error: undefined, retryAt: this.now() + retryMs });
      return;
    }
    const parsed = parseTerms(JSON.parse(terms));
    if (Buffer.byteLength(terms) > maxTermsBytes || canonicalTerms(parsed) !== terms || sha256(terms) !== market.termsHash
      || parsed.closes_at !== market.closesAt || parsed.resolves_at !== market.resolvesAt || parsed.resolve_by !== market.resolveBy) {
      throw new Error("Published terms do not match the on-chain market commitment");
    }
    return this.reconcileResolution(market, terms, ledgerTime, renew);
  }

  private async reconcileResolution(market: Market, terms: string, ledgerTime: number, renew: () => Promise<void>) {
    const genlayer = this.dependencies.genlayer;
    const key = marketKey(this.dependencies.stellar.vault, market.id);
    const attempt = market.attempt;
    if (!attempt) {
      if (await this.genlayerBusy(market, ledgerTime)) return;
      const id = randomUUID();
      const tx = { ...await genlayer.prepareResolution(key, terms, market.termsHash, id), preparedAt: this.now() };
      await renew();
      await this.journal.updateMarket(market.id, { state: "AWAITING_RESOLUTION", attempt: { id, tx }, error: undefined, retryAt: undefined });
      await genlayer.send(tx);
      return;
    }
    if (!attempt.protocolId) {
      for (const hash of [attempt.tx.hash, ...(attempt.tx.replacedHashes ?? [])]) {
        const admission = await genlayer.admission({ hash });
        if (admission.state === "pending") continue;
        await renew();
        if (admission.state === "failed") return await this.retryMarket(market, "GenLayer transaction reverted before consensus admission");
        if ("protocolId" in admission) await this.journal.updateMarket(market.id, { attempt: { ...attempt, protocolId: admission.protocolId }, error: undefined });
        return;
      }
      await renew();
      return this.retryGenLayerEnvelope(market, attempt, "tx", renew);
    }
    const result = await genlayer.resolution(attempt.protocolId, key, market.termsHash, attempt.id);
    await renew();
    if (result.state === "failed") {
      await this.journal.updateMarket(market.id, {
        state: "UNDETERMINED", attempt: undefined, pendingChecks: undefined, revertChecks: undefined, retryAt: undefined,
        error: "GenLayer finalized an undetermined, canceled, or failed review. This result is terminal; refunds open after the published deadline.",
      });
      return;
    }
    if (result.state === "reverted") {
      const checks = (market.revertChecks ?? 0) + 1;
      if (checks > maxResolutionReverts || ledgerTime >= market.resolveBy) {
        await this.journal.updateMarket(market.id, {
          state: "UNDETERMINED", attempt: undefined, pendingChecks: undefined, revertChecks: undefined, retryAt: undefined,
          error: "GenLayer repeatedly reverted the resolution transaction before writing state; refunds open after the published deadline.",
        });
        return;
      }
      await this.journal.updateMarket(market.id, {
        attempt: undefined, revertChecks: checks, retryAt: this.now() + resolutionRevertRetryMs, error: undefined,
      });
      return;
    }
    if (result.state === "pending") return this.reconcileFinalization(market, attempt, result.canFinalize, ledgerTime, renew);
    if (result.outcome === "PENDING") {
      const checks = (market.pendingChecks ?? 0) + 1;
      await this.journal.updateMarket(market.id, {
        attempt: undefined, pendingChecks: checks, revertChecks: undefined, retryAt: this.now() + pendingRetryMs(checks), error: undefined,
      });
      return;
    }
    await this.journal.updateMarket(market.id, {
      state: "AWAITING_SETTLEMENT", attempt: undefined, pendingChecks: undefined, revertChecks: undefined, error: undefined, retryAt: undefined,
      resolution: { outcome: result.outcome, genlayerTx: attempt.protocolId, evidenceHash: result.evidenceHash, evidence: result.evidence },
    });
  }

  private async reconcileFinalization(market: Market, attempt: ResolutionAttempt, canFinalize: boolean, ledgerTime: number, renew: () => Promise<void>) {
    const genlayer = this.dependencies.genlayer;
    const signed = attempt.finalization;
    if (signed?.nonceWasConsumed) return;
    if (signed) {
      for (const hash of [signed.hash, ...(signed.replacedHashes ?? [])]) {
        const envelope = await genlayer.envelope({ hash });
        if (!envelope) continue;
        await renew();
        const finalization = envelope.status === "success" ? { ...signed, nonceWasConsumed: true } : undefined;
        await this.journal.updateMarket(market.id, { attempt: { ...attempt, finalization } });
        return;
      }
      await renew();
      if (canFinalize) await this.retryGenLayerEnvelope(market, attempt, "finalization", renew);
      return;
    }
    if (!canFinalize || !attempt.protocolId || await this.genlayerBusy(market, ledgerTime)) return;
    const finalization = { ...await genlayer.prepareFinalization(attempt.protocolId), preparedAt: this.now() };
    await renew();
    await this.journal.updateMarket(market.id, { attempt: { ...attempt, finalization } });
    await genlayer.send(finalization);
  }

  private async retryGenLayerEnvelope(market: Market, attempt: ResolutionAttempt, field: "tx" | "finalization", renew: () => Promise<void>) {
    const genlayer = this.dependencies.genlayer;
    const signed = attempt[field];
    if (!signed || signed.nonceWasConsumed) return;
    if (signed.preparedAt === undefined) {
      await this.journal.updateMarket(market.id, { attempt: { ...attempt, [field]: { ...signed, preparedAt: this.now() } } });
      return genlayer.send(signed);
    }
    if (this.now() - signed.preparedAt < transactionRecoveryAgeMs) return genlayer.send(signed);
    const recovery = await genlayer.recoverEnvelope(signed);
    await renew();
    if (recovery.state === "included") return;
    if (recovery.state === "advanced") {
      if (field === "tx") {
        await this.retryMarket(market, "GenLayer signer nonce advanced before consensus admission; retrying with a fresh attempt");
        return;
      }
      await this.journal.updateMarket(market.id, { attempt: { ...attempt, finalization: undefined } });
      return;
    }
    const replacement = { ...recovery.transaction, preparedAt: this.now(), replacedHashes: [signed.hash, ...(signed.replacedHashes ?? [])] };
    await this.journal.updateMarket(market.id, { attempt: { ...attempt, [field]: replacement } });
    await genlayer.send(replacement);
  }

  private async genlayerBusy(market: Market, ledgerTime: number) {
    return (await this.journal.markets()).some((other) => other.id !== market.id && other.resolveBy > ledgerTime
      && other.attempt && ((!other.attempt.protocolId && !other.attempt.tx.nonceWasConsumed)
        || (other.attempt.finalization && !other.attempt.finalization.nonceWasConsumed)));
  }

  private async retryMarket(market: Market, error?: string, delay = retryMs) {
    await this.journal.updateMarket(market.id, { attempt: undefined, retryAt: this.now() + delay, error });
  }

  private async reconcileSettlement(market: Market, ledgerTime: number, renew: () => Promise<void>) {
    const stellar = this.dependencies.stellar;
    if (market.settlement) {
      const receipt = await stellar.settlementReceipt(market, market.settlement);
      await renew();
      if (receipt && receipt !== "failed") return await this.finishMarket(market, receipt, renew);
      if (receipt === "failed" || (market.settlement.expiresAt ?? 0) <= ledgerTime) {
        await this.journal.updateMarket(market.id, { settlement: undefined, retryAt: this.now() + retryMs });
        return;
      }
      return stellar.sendSettlement(market, market.settlement);
    }
    const blocked = (await this.journal.markets()).some((other) => other.id !== market.id && (other.settlement?.expiresAt ?? 0) > ledgerTime);
    if (blocked) return;
    const settlement = await stellar.prepareSettlement(market, ledgerTime);
    await renew();
    await this.journal.updateMarket(market.id, { settlement, error: undefined });
    await stellar.sendSettlement(market, settlement);
  }

  private async reconcileVoid(market: Market, ledgerTime: number, renew: () => Promise<void>) {
    const stellar = this.dependencies.stellar;
    if (market.voided) {
      const receipt = await stellar.voidReceipt(market, market.voided);
      await renew();
      if (receipt && receipt !== "failed") return await this.finishMarket(market, receipt, renew);
      if (receipt === "failed" || (market.voided.expiresAt ?? 0) <= ledgerTime) {
        await this.journal.updateMarket(market.id, {
          voided: undefined, retryAt: this.now() + retryMs,
          error: receipt === "failed" ? "Stellar rejected the refund transaction" : undefined,
        });
        return;
      }
      return stellar.sendVoid(market, market.voided);
    }
    const voided = await stellar.prepareVoid(market, ledgerTime);
    await renew();
    await this.journal.updateMarket(market.id, {
      state: "AWAITING_SETTLEMENT", voided, attempt: undefined, pendingChecks: undefined, revertChecks: undefined, resolution: undefined, settlement: undefined,
      error: undefined, retryAt: undefined,
    });
    await stellar.sendVoid(market, voided);
  }

  private async finishMarket(market: Market, settlement: Settlement, renew: () => Promise<void>) {
    await renew();
    const evidence = market.resolution && market.resolution.outcome === settlement.outcome && market.resolution.genlayerTx === settlement.genlayerTx
      && market.resolution.evidenceHash === settlement.evidenceHash ? market.resolution.evidence : undefined;
    await this.journal.updateMarket(market.id, {
      ...settlement, genlayerTx: settlement.genlayerTx, evidenceHash: settlement.evidenceHash,
      state: "SETTLED", evidence, attempt: undefined, pendingChecks: undefined, revertChecks: undefined, resolution: undefined, settlement: undefined, voided: undefined,
      error: undefined, retryAt: undefined,
    });
  }

  private async runWithdrawal(withdrawal: Withdrawal, renew: () => Promise<void>, pass: WithdrawalPass) {
    try {
      await this.reconcileWithdrawal(withdrawal, renew, pass);
    } catch (error) {
      await renew();
      await this.journal.updateWithdrawal(withdrawal, { error: message(error), retryAt: this.now() + retryMs });
      this.log(`Withdrawal ${withdrawal.id}: ${message(error)}`);
    }
  }

  private async reconcileWithdrawal(withdrawal: Withdrawal, renew: () => Promise<void>, pass: WithdrawalPass) {
    const stellar = this.dependencies.stellar;
    const burn = stellar.burnCommitment(withdrawal);
    if (!withdrawal.sourceMessage) {
      const sourceMessage = verifySourceMessage(burn, await stellar.sourceMessages(withdrawal));
      await renew();
      await this.journal.updateWithdrawal(withdrawal, { sourceMessage, error: undefined, retryAt: undefined });
      return;
    }
    if (!withdrawal.nonce) {
      const fetchIris = this.dependencies.fetchIris ?? irisMessages;
      const proof = selectAttestation(burn, [withdrawal.sourceMessage], await fetchIris(withdrawal.sourceTxHash));
      await renew();
      if (!proof) return;
      const owner = pass.nonceOwners.get(proof.nonce);
      if (owner !== undefined && owner !== withdrawalKey(withdrawal)) {
        throw new Error("Circle nonce already belongs to another vault withdrawal");
      }
      await this.journal.updateWithdrawal(withdrawal, {
        state: "ATTESTED", message: proof.message, attestation: proof.attestation, nonce: proof.nonce,
        destinationAmount: String(proof.netAmount), error: undefined, retryAt: undefined,
      });
      pass.nonceOwners.set(proof.nonce, withdrawalKey(withdrawal));
      return;
    }
    const proof = selectAttestation(burn, [withdrawal.sourceMessage], [{
      status: "complete", cctpVersion: 2, message: withdrawal.message, attestation: withdrawal.attestation,
    }]);
    if (!proof || proof.nonce !== withdrawal.nonce) throw new Error("Stored attestation changed the committed Circle nonce");
    return this.reconcileMint(withdrawal, proof, renew, pass);
  }

  private async reconcileMint(withdrawal: Withdrawal, proof: AttestationProof, renew: () => Promise<void>, pass: WithdrawalPass) {
    const destination = this.dependencies.destinations.get(withdrawal.destinationDomain);
    if (!destination) throw new Error("CCTP route has no configured destination relayer");
    if (withdrawal.destinationTxHash) {
      const receipt = await destination.receipt(proof, withdrawal.destinationTxHash);
      await renew();
      if (receipt.state === "minted") return await this.finishWithdrawal(withdrawal, receipt.hash);
      if (receipt.state !== "confirming") await this.journal.updateWithdrawal(withdrawal, { state: "ATTESTED", destinationTxHash: undefined });
      return;
    }
    const mint = withdrawal.mint;
    if (mint) {
      const receipt = await destination.receipt(proof, mint.hash);
      await renew();
      if (receipt.state === "minted") return await this.finishWithdrawal(withdrawal, receipt.hash);
      if (receipt.state === "confirming") return;
      if (receipt.state === "failed") {
        await this.journal.updateWithdrawal(withdrawal, {
          mint: undefined, state: "ATTESTED", retryAt: this.now() + retryMs, mintHistory: this.mintHistory(withdrawal, mint.hash, "reverted"),
        });
        return;
      }
    }
    if (await destination.nonceUsed(proof)) {
      const observed = await destination.findMint(proof, withdrawal.scanTo);
      await renew();
      if (!observed.hash) {
        await this.journal.updateWithdrawal(withdrawal, { state: "MINT_SUBMITTED", scanTo: observed.scanTo });
        return;
      }
      const receipt = await destination.receipt(proof, observed.hash);
      await renew();
      if (receipt.state === "minted") await this.finishWithdrawal(withdrawal, receipt.hash);
      return;
    }
    await renew();
    if (mint) return this.retryMint(withdrawal, mint, proof, destination, renew);
    if (pass.unknownMintNonce.has(withdrawal.destinationDomain)) return;
    const minimumNonce = pass.minimumNonce.get(withdrawal.destinationDomain) ?? 0;
    const prepared = await destination.prepareMint(proof, minimumNonce);
    if (!prepared) return;
    const signed = { ...prepared, preparedAt: this.now() };
    await renew();
    await this.journal.updateWithdrawal(withdrawal, { state: "MINT_SUBMITTED", mint: signed, error: undefined, retryAt: undefined });
    if (signed.nonce !== undefined && Number.isSafeInteger(signed.nonce)) {
      pass.minimumNonce.set(withdrawal.destinationDomain, Math.max(minimumNonce, signed.nonce + 1));
    } else {
      pass.unknownMintNonce.add(withdrawal.destinationDomain);
    }
    await destination.sendMint(proof, signed);
  }

  private async retryMint(withdrawal: Withdrawal, mint: NonNullable<Withdrawal["mint"]>, proof: AttestationProof, destination: Destination, renew: () => Promise<void>) {
    if (mint.preparedAt === undefined) {
      await this.journal.updateWithdrawal(withdrawal, { mint: { ...mint, preparedAt: this.now() } });
      return destination.sendMint(proof, mint);
    }
    if (this.now() - mint.preparedAt < transactionRecoveryAgeMs) return destination.sendMint(proof, mint);

    const recovery = await destination.recoverMint(proof, mint);
    if (recovery.state === "included" || await destination.nonceUsed(proof)) return;
    await renew();
    if (recovery.state === "advanced") {
      await this.journal.updateWithdrawal(withdrawal, {
        mint: undefined, state: "ATTESTED", error: undefined, retryAt: undefined,
        mintHistory: this.mintHistory(withdrawal, mint.hash, "nonce-advanced"),
      });
      return;
    }
    const signed = { ...recovery.transaction, preparedAt: this.now() };
    await this.journal.updateWithdrawal(withdrawal, { mint: signed, mintHistory: this.mintHistory(withdrawal, mint.hash, "replaced") });
    await destination.sendMint(proof, signed);
  }

  private mintHistory(withdrawal: Withdrawal, hash: string, state: NonNullable<Withdrawal["mintHistory"]>[number]["state"]) {
    return [...(withdrawal.mintHistory ?? []), { hash, timestamp: this.now(), state }];
  }

  private async finishWithdrawal(withdrawal: Withdrawal, hash: string) {
    await this.journal.updateWithdrawal(withdrawal, {
      state: "MINTED", destinationTxHash: hash, destinationFinalized: true, mint: undefined, scanTo: undefined, retryAt: undefined, error: undefined,
    });
  }
}

function withdrawalPass(withdrawals: Withdrawal[]): WithdrawalPass {
  const pass: WithdrawalPass = {
    nonceOwners: new Map(),
    minimumNonce: new Map(),
    unknownMintNonce: new Set(),
  };
  for (const withdrawal of withdrawals) {
    if (withdrawal.nonce && !pass.nonceOwners.has(withdrawal.nonce)) {
      pass.nonceOwners.set(withdrawal.nonce, withdrawalKey(withdrawal));
    }
    if (!withdrawal.mint) continue;
    const nonce = withdrawal.mint.nonce;
    if (nonce === undefined || !Number.isSafeInteger(nonce)) {
      pass.unknownMintNonce.add(withdrawal.destinationDomain);
      continue;
    }
    pass.minimumNonce.set(withdrawal.destinationDomain, Math.max(
      pass.minimumNonce.get(withdrawal.destinationDomain) ?? 0,
      nonce + 1,
    ));
  }
  return pass;
}

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function endpoint(name: string, fallback?: string) {
  const url = new URL(process.env[name]?.trim() || fallback || required(name));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error(`${name} requires HTTPS or a local HTTP endpoint`);
  }
  return url.toString();
}

export type WorkerMode = "daemon" | "once" | "settle" | "watch";

function boundedSeconds(name: string, fallbackMs: number, minimumMs: number, maximumMs: number) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number of seconds`);
  return Math.min(maximumMs, Math.max(minimumMs, Math.round(parsed * 1_000)));
}

export async function runWorker(options: {
  signal: AbortSignal;
  once?: boolean;
  mode?: WorkerMode;
  settleBudgetMs?: number;
  watchHorizonMs?: number;
  watchBudgetMs?: number;
}) {
  const network = genlayerNetwork(process.env.GENLAYER_NETWORK?.trim());
  const lookup = genlayerResolutionLookup(process.env.GENLAYER_RESOLUTION_LOOKUP?.trim());
  const vault = required("NEXT_PUBLIC_STELLAR_VAULT");
  const resolver = required("GENLAYER_CONTRACT_ADDRESS");
  const key = `0x${hash32(required("CCTP_EVM_RELAYER_KEY"))}` as Hex;
  const start = process.env.STELLAR_START_LEDGER?.trim();
  const startLedger = start ? Number(start) : undefined;
  if (startLedger !== undefined && (!Number.isInteger(startLedger) || startLedger < 1 || startLedger > 0xffffffff)) {
    throw new Error("STELLAR_START_LEDGER requires a positive Stellar ledger sequence");
  }
  const archive = process.env.STELLAR_ARCHIVE_RPC_URL?.trim() ? endpoint("STELLAR_ARCHIVE_RPC_URL") : undefined;
  const stellar = new Stellar(vault, endpoint("STELLAR_RPC_URL", process.env.NEXT_PUBLIC_STELLAR_RPC_URL || "https://soroban-testnet.stellar.org"), required("STELLAR_RELAYER_SECRET"), archive);
  const genlayer = new GenLayer(network, endpoint("GENLAYER_RPC_URL"), resolver, `0x${hash32(required("GENLAYER_SIGNER_KEY"))}`, lookup);
  const destinations = new Map([
    [6, new EvmDestination(6, endpoint("BASE_SEPOLIA_RPC_URL", "https://sepolia.base.org"), key)],
    [3, new EvmDestination(3, endpoint("ARBITRUM_SEPOLIA_RPC_URL", "https://sepolia-rollup.arbitrum.io/rpc"), key)],
  ]);
  const journal = openJournal();
  try {
    await journal.bindDeployment(vault, `${network}:${genlayer.address.toLowerCase()}`);
    const relayedHash = process.env.WORKER_TERMS_HASH?.trim();
    const relayedTerms = process.env.WORKER_TERMS;
    if (relayedHash || relayedTerms) {
      if (!relayedHash || !relayedTerms) throw new Error("WORKER_TERMS_HASH and WORKER_TERMS must be provided together");
      await journal.putTerms(relayedHash, relayedTerms);
    }
    const worker = new PredictionWorker(journal, { stellar, genlayer, destinations, startLedger });
    const mode: WorkerMode = options.mode ?? (options.once ? "once" : "daemon");
    if (mode === "once") {
      await worker.tick({ requireScan: true });
      return;
    }
    if (mode === "settle") {
      const budget = options.settleBudgetMs ?? boundedSeconds("WORKER_SETTLE_SECONDS", defaultSettleBudgetMs, 10_000, 2_400_000);
      const result = await worker.settleWindow({
        deadline: Date.now() + budget, signal: options.signal, requireScan: true,
      });
      console.log(JSON.stringify({ mode, complete: result.complete, due: result.due, ticks: result.ticks }));
      return;
    }
    if (mode === "watch") {
      const horizon = options.watchHorizonMs ?? boundedSeconds("WORKER_WATCH_HORIZON_SECONDS", defaultWatchHorizonMs, 1_000, 1_200_000);
      const budget = options.watchBudgetMs ?? boundedSeconds("WORKER_WATCH_SECONDS", defaultWatchBudgetMs, 60_000, 1_800_000);
      const settleBudget = options.settleBudgetMs ?? boundedSeconds("WORKER_SETTLE_SECONDS", defaultSettleBudgetMs, 10_000, 2_400_000);
      const result = await worker.watchWindow({
        deadline: Date.now() + budget, horizonMs: horizon, settleBudgetMs: settleBudget, signal: options.signal, requireScan: true,
      });
      console.log(JSON.stringify({ mode, handled: result.handled, due: result.due }));
      return;
    }
    while (!options.signal.aborted) {
      try {
        await worker.tick();
      } catch (error) {
        console.error(`Worker tick: ${message(error)}`);
      }
      await setTimeout(pollMs, undefined, { signal: options.signal }).catch((error: unknown) => {
        if (!options.signal.aborted) throw error;
      });
    }
  } finally {
    await journal.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  const args = process.argv.slice(2);
  const mode: WorkerMode = args.includes("--watch") ? "watch"
    : args.includes("--settle") ? "settle"
      : args.includes("--once") ? "once" : "daemon";
  runWorker({ signal: controller.signal, mode }).catch((error: unknown) => {
    console.error(message(error));
    process.exitCode = 1;
  });
}
