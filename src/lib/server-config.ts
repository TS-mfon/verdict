import { StrKey } from "@stellar/stellar-sdk";
import { SMART_ACCOUNT_DEFAULTS, TESTNET_RPC, type AppConfig } from "./config.ts";

export function publicConfig(): AppConfig {
  const vault = process.env.NEXT_PUBLIC_STELLAR_VAULT ?? "";
  const curator = process.env.NEXT_PUBLIC_CURATOR_ADDRESS ?? "";
  const relay = process.env.NEXT_PUBLIC_RELAYER_ADDRESS ?? "";
  const operator = process.env.NEXT_PUBLIC_OPERATOR_ADDRESS ?? "";
  const smartAccountEnabled = process.env.NEXT_PUBLIC_SMART_ACCOUNTS === "true";
  const configuredRelayer = process.env.NEXT_PUBLIC_SMART_ACCOUNT_RELAYER_URL?.trim() ?? "";
  // The SDF relayer only accepts its own allowlisted browser origins. Every
  // browser request goes through the same-origin Vercel relay instead; the
  // upstream URL remains server-only.
  const relayerUrl = configuredRelayer.startsWith("/") ? configuredRelayer : "/api/relayer";
  return {
    vault: StrKey.isValidContract(vault) ? vault : "",
    curator: StrKey.isValidEd25519PublicKey(curator) ? curator : "",
    relay: StrKey.isValidEd25519PublicKey(relay) ? relay : "",
    operator: StrKey.isValidEd25519PublicKey(operator) ? operator : "",
    rpcUrl: process.env.NEXT_PUBLIC_STELLAR_RPC_URL || TESTNET_RPC,
    testFunds: Boolean(process.env.STELLAR_TEST_USER_SECRET?.trim()),
    emailAuth: Boolean(process.env.NEON_AUTH_BASE_URL?.trim()),
    genlayerExplorer: process.env.GENLAYER_NETWORK === "studionet" || process.env.GENLAYER_NETWORK === "studio-dev"
      ? "" : "https://explorer-bradbury.genlayer.com/tx/0x",
    smartAccount: {
      enabled: smartAccountEnabled,
      rpcUrl: process.env.NEXT_PUBLIC_SMART_ACCOUNT_RPC_URL || process.env.NEXT_PUBLIC_STELLAR_RPC_URL || TESTNET_RPC,
      accountWasmHash: process.env.NEXT_PUBLIC_SMART_ACCOUNT_WASM_HASH || SMART_ACCOUNT_DEFAULTS.accountWasmHash,
      webauthnVerifier: process.env.NEXT_PUBLIC_WEBAUTHN_VERIFIER || SMART_ACCOUNT_DEFAULTS.webauthnVerifier,
      ed25519Verifier: process.env.NEXT_PUBLIC_ED25519_VERIFIER || SMART_ACCOUNT_DEFAULTS.ed25519Verifier,
      relayerUrl: smartAccountEnabled ? relayerUrl : undefined,
    },
  };
}

export function journalPath() {
  // Tests and local fixtures deliberately set APP_DB_PATH, including :memory:.
  // Hosted runtimes have no local path, so they use the shared Postgres journal.
  return process.env.APP_DB_PATH || process.env.DATABASE_URL || ".data/markets.sqlite";
}
