import {
  Account, BASE_FEE, Keypair, Networks, Operation, Transaction, TransactionBuilder, rpc,
} from "@stellar/stellar-sdk";
import {
  RelayerPolicyError, resourceFeeExceeded, validateSponsoredOperation, type RelayBody,
  type SponsorshipPolicy, type SponsoredOperation,
} from "./relayer-policy.ts";

export type RelayerServer = Pick<
  rpc.Server,
  "getAccount" | "simulateTransaction" | "sendTransaction" | "getTransaction" | "getContractWasmByContractId"
>;

export type SponsorResult = {
  success: boolean;
  hash?: string;
  status?: string;
  ledger?: number;
  error?: string;
};

type SponsorDeps = {
  server: RelayerServer;
  keypair: Keypair;
  policy: SponsorshipPolicy;
  maxResourceFee: number;
  sleep?: (milliseconds: number) => Promise<void>;
  confirmAttempts?: number;
};

const MAX_SUBMIT_ATTEMPTS = 3;
const CONFIRM_ATTEMPTS = 16;
const CONFIRM_DELAY_MS = 1_250;
let submissionQueue: Promise<unknown> = Promise.resolve();

function queued<T>(work: () => Promise<T>): Promise<T> {
  const next = submissionQueue.then(work, work);
  submissionQueue = next.then(() => undefined, () => undefined);
  return next;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, milliseconds); });
}

function sendFailureCode(response: rpc.Api.SendTransactionResponse) {
  try {
    return response.errorResult?.result.type ?? "";
  } catch {
    return "";
  }
}

function buildDraft(source: Awaited<ReturnType<RelayerServer["getAccount"]>>, operation: SponsoredOperation) {
  // TransactionBuilder consumes the Account object's sequence number when it
  // builds. Clone it so simulation and assembly both start from the exact
  // sequence returned by RPC instead of incrementing twice.
  const builderSource = new Account(source.accountId(), source.sequenceNumber());
  return new TransactionBuilder(builderSource, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeHostFunction({ func: operation.func, auth: operation.auth }))
    .setTimeout(180)
    .build();
}

function assembleDraft(operation: SponsoredOperation, sequence: string, simulation: rpc.Api.SimulateTransactionSuccessResponse) {
  return rpc.assembleTransaction(buildDraft(new Account(inputAccountId(operation), sequence), operation), simulation).build();
}

function inputAccountId(operation: SponsoredOperation) {
  if (!operation.inputAccount) throw new RelayerPolicyError("The sponsored transaction is missing its fee source.", 500);
  return operation.inputAccount;
}

export async function sponsorLocally(
  body: Extract<RelayBody, { func: string }>,
  deps: SponsorDeps,
): Promise<SponsorResult> {
  let operation: SponsoredOperation;
  try {
    operation = await validateSponsoredOperation(body, deps.policy);
  } catch (error) {
    if (error instanceof RelayerPolicyError) throw error;
    throw new RelayerPolicyError("This operation is not eligible for sponsorship.", 400);
  }
  operation.inputAccount = deps.keypair.publicKey();
  const sleep = deps.sleep ?? defaultSleep;
  return queued(() => submitWithRetries(operation, deps, sleep));
}

async function submitWithRetries(
  operation: SponsoredOperation,
  deps: SponsorDeps,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<SponsorResult> {
  let hash = "";
  for (let attempt = 0; attempt < MAX_SUBMIT_ATTEMPTS; attempt += 1) {
    const inputAccount = await deps.server.getAccount(deps.keypair.publicKey()).catch(error => {
      const message = error instanceof Error ? error.message : "Stellar RPC is unavailable.";
      console.warn("Sponsored transaction source lookup failed.", message.slice(0, 240));
      throw new RelayerPolicyError("Stellar could not prepare this sponsored transaction. Try again shortly.", 503);
    });

    let simulation: rpc.Api.SimulateTransactionResponse;
    try {
      simulation = await deps.server.simulateTransaction(buildDraft(inputAccount, operation));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Stellar RPC is unavailable.";
      console.warn("Sponsored transaction simulation failed.", message.slice(0, 240));
      throw new RelayerPolicyError("Stellar could not prepare this sponsored transaction. Try again shortly.", 503);
    }

    if (rpc.Api.isSimulationRestore(simulation)) {
      throw new RelayerPolicyError("This request needs expired Stellar state restored. Refresh and try again.", 409);
    }
    if (rpc.Api.isSimulationError(simulation)) {
      console.warn("Sponsored transaction rejected during simulation.", simulation.error.slice(0, 300));
      throw new RelayerPolicyError("Stellar rejected this sponsored transaction before submission.", 400);
    }
    if (resourceFeeExceeded(simulation.minResourceFee, deps.maxResourceFee)) {
      console.warn("Sponsored transaction resource fee exceeded the configured maximum.", simulation.minResourceFee);
      throw new RelayerPolicyError("Resource fee exceeds configured maximum", 413);
    }

    let signed: Transaction;
    try {
      const assembled = assembleDraft(operation, inputAccount.sequenceNumber(), simulation);
      signed = TransactionBuilder.fromXDR(assembled.toXDR(), Networks.TESTNET) as Transaction;
      // The sponsor's sequence may change before an outer retry. Use the fresh
      // simulation immediately before submission whenever the retry loop advanced.
      signed.sign(deps.keypair);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Transaction assembly failed.";
      console.warn("Sponsored transaction assembly failed.", message.slice(0, 240));
      throw new RelayerPolicyError("Stellar could not assemble this sponsored transaction. Try again shortly.", 503);
    }

    let sent: rpc.Api.SendTransactionResponse;
    try {
      sent = await deps.server.sendTransaction(signed);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Stellar submission failed.";
      console.warn("Sponsored transaction submission is uncertain.", message.slice(0, 240));
      throw new RelayerPolicyError("Stellar did not confirm receipt of the sponsored transaction. Check your activity before retrying.", 502);
    }

    if (sent.status === "PENDING" || sent.status === "DUPLICATE") {
      hash = sent.hash;
      break;
    }
    if (sent.status === "TRY_AGAIN_LATER") {
      if (attempt < MAX_SUBMIT_ATTEMPTS - 1) {
        await sleep(450 * (attempt + 1));
        continue;
      }
      throw new RelayerPolicyError("Stellar is busy right now. Try again in a moment.", 503);
    }

    const code = sendFailureCode(sent);
    if (code !== "txBadSeq") {
      console.warn("Sponsor rejected diagnostic.", code, sent.errorResult?.toXDR("base64").slice(0, 300));
    }
    if (code === "txBadSeq" && attempt < MAX_SUBMIT_ATTEMPTS - 1) {
      await sleep(1_100 * (attempt + 1));
      continue;
    }
    console.warn("Sponsored transaction was rejected by Stellar.", code || "unknown");
    if (code === "txInsufficientBalance" || code === "txInsufficientFee") {
      throw new RelayerPolicyError("The sponsorship pool is temporarily unavailable. Try again shortly.", 503);
    }
    throw new RelayerPolicyError("Stellar rejected this sponsored transaction.", 400);
  }

  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) {
    throw new RelayerPolicyError("The sponsorship service did not return a valid transaction hash.", 502);
  }

  const attempts = deps.confirmAttempts ?? CONFIRM_ATTEMPTS;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const receipt = await deps.server.getTransaction(hash).catch(() => undefined);
    if (receipt?.status === "SUCCESS") {
      return { success: true, hash, status: "confirmed", ledger: receipt.ledger };
    }
    if (receipt?.status === "FAILED") {
      return { success: false, hash, status: "failed", error: "The sponsored Stellar transaction failed on-chain." };
    }
    if (attempt < attempts - 1) await sleep(CONFIRM_DELAY_MS);
  }
  return { success: true, hash, status: "pending" };
}
