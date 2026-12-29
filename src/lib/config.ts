export const TESTNET_RPC = "https://soroban-testnet.stellar.org";
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const CCTP_TOKEN_MESSENGER_MINTER = "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP";

export const SMART_ACCOUNT_DEFAULTS = {
  accountWasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
  webauthnVerifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
  ed25519Verifier: "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4",
  relayerUrl: "https://smart-account-relayer-proxy.sdf-ecosystem.workers.dev",
} as const;

export const CCTP_ROUTES = [
  { domain: 6, chainId: 84532, label: "Base Sepolia", explorer: "https://sepolia.basescan.org/tx/" },
  { domain: 3, chainId: 421614, label: "Arbitrum Sepolia", explorer: "https://sepolia.arbiscan.io/tx/" },
] as const;

export function stellarExplorer(hash: string, kind: "tx" | "contract" | "account" = "tx") {
  return "https://stellar.expert/explorer/testnet/" + kind + "/" + encodeURIComponent(hash);
}

export type AppConfig = {
  vault: string;
  curator: string;
  relay: string;
  operator?: string;
  rpcUrl: string;
  genlayerExplorer: string;
  testFunds?: boolean;
  emailAuth?: boolean;
  smartAccount?: {
    enabled: boolean;
    rpcUrl: string;
    accountWasmHash: string;
    webauthnVerifier: string;
    ed25519Verifier?: string;
    relayerUrl?: string;
  };
};
