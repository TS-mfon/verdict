import { Address, StrKey, xdr } from "@stellar/stellar-sdk";

export type RelayBody =
  | { xdr: string }
  | { func: string; auth: string[] };

export type SponsoredOperation = {
  kind: "deploy" | "vault" | "smart-account";
  func: xdr.HostFunction;
  auth: xdr.SorobanAuthorizationEntry[];
  target?: string;
  inputAccount?: string;
};

export type SponsorshipPolicy = {
  vault: string;
  accountWasmHash: string;
  verifySmartAccount: (contractId: string) => Promise<boolean>;
};

export class RelayerPolicyError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "RelayerPolicyError";
    this.status = status;
  }
}

function parseHostFunction(funcXdr: string) {
  try {
    return xdr.HostFunction.fromXDR(funcXdr, "base64");
  } catch {
    throw new RelayerPolicyError("The relayer request contains an invalid contract function.");
  }
}

function parseAuthEntries(authXdrs: string[]) {
  try {
    return authXdrs.map(entry => xdr.SorobanAuthorizationEntry.fromXDR(entry, "base64"));
  } catch {
    throw new RelayerPolicyError("The relayer request contains an invalid authorization entry.");
  }
}

function authAddress(entry: xdr.SorobanAuthorizationEntry) {
  const credentials = entry.credentials;
  if (credentials.type === "sorobanCredentialsAddressV2") {
    return Address.fromScAddress(credentials.addressV2.address).toString();
  }
  if (credentials.type === "sorobanCredentialsAddress") {
    return Address.fromScAddress(credentials.address.address).toString();
  }
  return "";
}

function wasmHashHex(value: Uint8Array) {
  return Buffer.from(value).toString("hex").toLowerCase();
}

export async function validateSponsoredOperation(
  body: Extract<RelayBody, { func: string }>,
  policy: SponsorshipPolicy,
): Promise<SponsoredOperation> {
  if (!StrKey.isValidContract(policy.vault)) {
    throw new RelayerPolicyError("Sponsored transactions are not configured for this deployment.", 503);
  }
  const func = parseHostFunction(body.func);
  const auth = parseAuthEntries(body.auth);

  if (func.type === "hostFunctionTypeCreateContractV2") {
    const create = func.createContractV2;
    if (!create || create.executable.type !== "contractExecutableWasm") {
      throw new RelayerPolicyError("This contract deployment is not eligible for sponsorship.");
    }
    if (wasmHashHex(create.executable.wasmHash.toBytes()) !== policy.accountWasmHash.toLowerCase()) {
      throw new RelayerPolicyError("Only Verdict passkey account deployments are sponsored.");
    }
    if (auth.length !== 1) {
      throw new RelayerPolicyError("A sponsored account deployment must contain exactly one authorization entry.");
    }
    const entry = auth[0];
    if (entry.rootInvocation.function.type !== "sorobanAuthorizedFunctionTypeCreateContractV2HostFn"
      || entry.rootInvocation.subInvocations.length !== 0) {
      throw new RelayerPolicyError("The deployment authorization does not match the sponsored contract.");
    }
    if (entry.rootInvocation.function.createContractV2HostFn.toXDR("base64") !== create.toXDR("base64")) {
      throw new RelayerPolicyError("The deployment authorization does not match the contract creation.");
    }
    return { kind: "deploy", func, auth };
  }

  if (func.type === "hostFunctionTypeInvokeContract") {
    if (auth.length === 0) {
      throw new RelayerPolicyError("Read-only requests do not need a sponsored transaction.");
    }
    const target = Address.fromScAddress(func.invokeContract.contractAddress).toString();
    if (target === policy.vault) {
      return { kind: "vault", func, auth, target };
    }
    const authorized = auth.some(entry => authAddress(entry) === target);
    if (authorized && await policy.verifySmartAccount(target)) {
      return { kind: "smart-account", func, auth, target };
    }
    console.warn("Sponsorship rejected target.", target.slice(0, 12), "authorized", authorized);
    throw new RelayerPolicyError("This contract call is not eligible for sponsorship.", 403);
  }

  throw new RelayerPolicyError("This operation is not eligible for sponsorship.");
}

export function maxResourceFeeFromEnv(raw = process.env.SMART_ACCOUNT_RELAYER_MAX_RESOURCE_FEE) {
  const parsed = raw ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return 5_000_000;
  return Math.min(parsed, 50_000_000);
}

export function resourceFeeExceeded(minResourceFee: string | number | bigint, limit: number) {
  try {
    return BigInt(minResourceFee) > BigInt(limit);
  } catch {
    return true;
  }
}

export function parseRelayBody(text: string): RelayBody {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new RelayerPolicyError("The relayer request must be valid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RelayerPolicyError("The relayer request must be a JSON object.");
  }
  const body = value as Record<string, unknown>;
  const keys = Object.keys(body);
  const maxStringLength = 60_000;
  if ("xdr" in body) {
    if (keys.some(key => key !== "xdr") || typeof body.xdr !== "string" || !body.xdr || body.xdr.length > maxStringLength) {
      throw new RelayerPolicyError("The relayer request has an invalid xdr field.");
    }
    return { xdr: body.xdr };
  }
  if ("func" in body || "auth" in body) {
    if (keys.some(key => key !== "func" && key !== "auth")
      || typeof body.func !== "string" || !body.func || body.func.length > maxStringLength
      || !Array.isArray(body.auth) || body.auth.length === 0 || body.auth.length > 8
      || !body.auth.every(entry => typeof entry === "string" && entry.length > 0 && entry.length <= maxStringLength)) {
      throw new RelayerPolicyError("The relayer request has an invalid func/auth payload.");
    }
    return { func: body.func, auth: body.auth as string[] };
  }
  throw new RelayerPolicyError("The relayer request must include xdr or func and auth.");
}
