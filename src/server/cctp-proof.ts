import { decodeEventLog, parseAbi, type Address, type Hex } from "viem";
import { hash32, type WithdrawalData } from "./journal";

export const STELLAR_DOMAIN = 27;
export const STELLAR_CCTP_MESSENGER = "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP";
export const STELLAR_CCTP_TRANSMITTER = "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY";
export const STELLAR_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const EVM_TESTNET_MESSENGER = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA" as const;
const EVM_TESTNET_TRANSMITTER = "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275" as const;
const STANDARD_FINALITY = 2000;
const ZERO_WORD = `0x${"00".repeat(32)}`;
const ZERO_ADDRESS = `0x${"00".repeat(20)}`;
const MSG_LENGTH = 376;

export const transmitterAbi = parseAbi([
  "function localDomain() view returns (uint32)",
  "function usedNonces(bytes32 nonce) view returns (uint256)",
  "function receiveMessage(bytes message,bytes attestation) returns (bool)",
  "event MessageReceived(address indexed caller,uint32 sourceDomain,bytes32 indexed nonce,bytes32 sender,uint32 indexed finalityThresholdExecuted,bytes messageBody)",
]);
const transferAbi = parseAbi(["event Transfer(address indexed from,address indexed to,uint256 value)"]);

const testnetRoutes = {
  3: { chainId: 421614, usdc: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d" },
  6: { chainId: 84532, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
} as const;

export function destinationRoute(domain: number) {
  if (domain !== 3 && domain !== 6) throw new Error("Unsupported CCTP destination domain");
  return { domain, ...testnetRoutes[domain], messenger: EVM_TESTNET_MESSENGER, transmitter: EVM_TESTNET_TRANSMITTER };
}

export type BurnCommitment = Pick<WithdrawalData, "amount" | "maxFee" | "destinationDomain" | "recipient"> & {
  stellarMessenger: Hex;
  stellarUsdc: Hex;
  vault: Hex;
};

type IrisMessage = { status?: unknown; cctpVersion?: unknown; message?: unknown; attestation?: unknown };
type DestinationRoute = ReturnType<typeof destinationRoute>;
type ReceiptLog = { address: Address; data: Hex; topics: readonly Hex[] };
type DestinationReceipt = { status: "success" | "reverted"; transactionHash: Hex; logs: readonly ReceiptLog[] };
export type AttestationProof = ReturnType<typeof verifyAttestedMessage>;

function parseMessage(value: unknown) {
  if (typeof value !== "string" || value.length !== MSG_LENGTH * 2 + 2 || !/^0x[\da-f]+$/i.test(value)) {
    throw new Error("CCTP requires the standard V2 message without hooks");
  }
  const bytes = Buffer.from(value.slice(2), "hex");
  const word = (offset: number) => `0x${bytes.subarray(offset, offset + 32).toString("hex")}` as Hex;
  return {
    message: value.toLowerCase() as Hex,
    version: bytes.readUInt32BE(0),
    sourceDomain: bytes.readUInt32BE(4),
    destinationDomain: bytes.readUInt32BE(8),
    nonce: word(12),
    sender: word(44),
    recipient: word(76),
    destinationCaller: word(108),
    finality: bytes.readUInt32BE(140),
    executedFinality: bytes.readUInt32BE(144),
    burnVersion: bytes.readUInt32BE(148),
    burnToken: word(152),
    mintRecipient: word(184),
    amount: BigInt(word(216)),
    messageSender: word(248),
    maxFee: BigInt(word(280)),
    fee: BigInt(word(312)),
    expiration: BigInt(word(344)),
    body: `0x${bytes.subarray(148).toString("hex")}` as Hex,
  };
}

function matchesBurn(message: ReturnType<typeof parseMessage>, burn: BurnCommitment): boolean {
  const amount = BigInt(burn.amount);
  const maxFee = BigInt(burn.maxFee);
  const target = destinationRoute(burn.destinationDomain);
  const mintRecipient = `0x${hash32(burn.recipient)}`;
  const messengerOnWire = `0x${target.messenger.slice(2).toLowerCase().padStart(64, "0")}`;
  return amount > 0n && maxFee >= 0n && maxFee < amount && amount % 10n === 0n && maxFee % 10n === 0n
    && /^0x0{24}[\da-f]{40}$/.test(mintRecipient) && mintRecipient !== ZERO_WORD
    && message.version === 1 && message.burnVersion === 1 && message.sourceDomain === STELLAR_DOMAIN
    && message.destinationDomain === target.domain && message.sender === burn.stellarMessenger
    && message.recipient === messengerOnWire && message.destinationCaller === ZERO_WORD
    && message.finality === STANDARD_FINALITY && message.burnToken === burn.stellarUsdc
    && message.mintRecipient === mintRecipient && message.messageSender === burn.vault
    && message.amount === amount / 10n && message.maxFee === maxFee / 10n;
}

export function verifySourceMessage(burn: BurnCommitment, messages: string[]): Hex {
  const matches = messages.flatMap((value) => {
    if (value.length !== MSG_LENGTH * 2 + 2) return [];
    const item = parseMessage(value);
    return matchesBurn(item, burn) && item.nonce === ZERO_WORD && item.executedFinality === 0 && item.fee === 0n && item.expiration === 0n
      ? [item.message] : [];
  });
  if (matches.length !== 1) throw new Error("Stellar receipt does not prove a unique matching CCTP message");
  return matches[0];
}

export function verifyAttestedMessage(burn: BurnCommitment, value: unknown, signature: unknown) {
  const message = parseMessage(value);
  if (!matchesBurn(message, burn) || message.nonce === ZERO_WORD || message.executedFinality < STANDARD_FINALITY
    || message.fee > message.maxFee || message.fee >= message.amount || message.expiration !== 0n) {
    throw new Error("CCTP attestation does not match the authorized Stellar burn");
  }
  if (typeof signature !== "string" || !/^0x(?:[\da-f]{130}){1,32}$/i.test(signature)) {
    throw new Error("Circle returned a malformed CCTP attestation");
  }
  return { ...message, attestation: signature.toLowerCase() as Hex, netAmount: message.amount - message.fee };
}

export function selectAttestation(burn: BurnCommitment, sourceMessages: string[], items: IrisMessage[]): AttestationProof | undefined {
  const source = verifySourceMessage(burn, sourceMessages);
  let pending = items.length === 0;
  const matches: AttestationProof[] = [];
  for (const item of items) {
    if (item.status === "pending_confirmations" || item.status === "pending") pending = true;
    if (item.status !== "complete" || item.cctpVersion !== 2) continue;
    let proof: AttestationProof;
    try {
      proof = verifyAttestedMessage(burn, item.message, item.attestation);
    } catch {
      continue;
    }
    // Iris fills only the nonce, executed finality, and executed fee for this Standard message.
    const immutable = (value: string) => value.slice(0, 26) + value.slice(90, 290) + value.slice(298, 626);
    if (immutable(proof.message) === immutable(source)) matches.push(proof);
  }
  if (matches.length > 1) throw new Error("Circle returned multiple attestations for one Stellar burn");
  if (matches.length === 1) return matches[0];
  if (pending) return undefined;
  throw new Error("Circle returned no attestation matching the Stellar burn");
}

export function verifyDestinationReceipt(receipt: DestinationReceipt, proof: AttestationProof, target: DestinationRoute): Hex {
  if (receipt.status !== "success") throw new Error("Destination CCTP transaction reverted");
  const recipient = `0x${proof.mintRecipient.slice(26)}`;
  let messages = 0;
  let mints = 0;
  for (const log of receipt.logs) {
    const [signature, ...fields] = log.topics;
    if (!signature) continue;
    const topics: [Hex, ...Hex[]] = [signature, ...fields];
    if (log.address.toLowerCase() === target.transmitter.toLowerCase()) {
      try {
        const event = decodeEventLog({ abi: transmitterAbi, eventName: "MessageReceived", data: log.data, topics });
        const { nonce, sourceDomain, sender, finalityThresholdExecuted, messageBody } = event.args;
        if (nonce === proof.nonce && sourceDomain === proof.sourceDomain && sender === proof.sender
          && finalityThresholdExecuted === proof.executedFinality && messageBody === proof.body) messages += 1;
      } catch {
        continue;
      }
    }
    if (log.address.toLowerCase() === target.usdc.toLowerCase()) {
      try {
        const event = decodeEventLog({ abi: transferAbi, eventName: "Transfer", data: log.data, topics });
        const { from, to, value } = event.args;
        if (from === ZERO_ADDRESS && to.toLowerCase() === recipient && value === proof.netAmount) mints += 1;
      } catch {
        continue;
      }
    }
  }
  if (messages !== 1) throw new Error("Destination receipt does not prove the exact CCTP message");
  if (mints !== 1) throw new Error("Destination receipt does not prove the exact native USDC mint");
  return receipt.transactionHash;
}
