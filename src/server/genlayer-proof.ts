import { hash32, sha256, type Outcome } from "./journal";

interface Binding {
  marketKey: string;
  termsHash: string;
  attemptId: string;
  contract: string;
  signer: string;
}

interface Receipt {
  state: string;
  recipient?: string;
  sender?: string;
  succeeded: boolean;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function verifyFinalResolution(receipt: Receipt, encoded: unknown, binding: Binding) {
  if (receipt.state !== "finalized") throw new Error("GenLayer transaction is not finalized");
  if (!receipt.succeeded) throw new Error("Finalized GenLayer transaction did not execute successfully");
  if (receipt.recipient?.toLowerCase() !== binding.contract.toLowerCase()) throw new Error("GenLayer receipt contract mismatch");
  if (receipt.sender?.toLowerCase() !== binding.signer.toLowerCase()) throw new Error("GenLayer receipt signer mismatch");
  if (encoded === "") return undefined;
  if (typeof encoded !== "string" || Buffer.byteLength(encoded) > 16_384) throw new Error("Invalid GenLayer resolution JSON");
  const result = JSON.parse(encoded) as Record<string, unknown>;
  if (!result || result.market_key !== binding.marketKey || result.terms_hash !== binding.termsHash) {
    throw new Error("GenLayer resolution is bound to different market terms");
  }
  if (result.attempt_id !== binding.attemptId) return undefined;
  const outcome = result.outcome;
  if (outcome !== "YES" && outcome !== "NO" && outcome !== "VOID" && outcome !== "PENDING") {
    throw new Error("Invalid GenLayer prediction outcome");
  }
  if (typeof result.evidence_hash !== "string" || !result.evidence || typeof result.evidence !== "object" || Array.isArray(result.evidence)) {
    throw new Error("Missing GenLayer resolution evidence");
  }
  const evidence = canonicalJson(result.evidence);
  const evidenceHash = hash32(result.evidence_hash);
  if (sha256(evidence) !== evidenceHash) throw new Error("GenLayer evidence hash does not match the finalized evidence");
  return { outcome: outcome as Outcome | "PENDING", evidenceHash, evidence };
}
