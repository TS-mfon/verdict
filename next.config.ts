import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  turbopack: {},
  webpack(config) {
    // smart-account-kit optionally imports its Stellar Wallets Kit adapter. This
    // app uses the kit's passkey core directly, so the peer dependency is not
    // installed and the adapter is never executed.
    config.ignoreWarnings = [
      ...(config.ignoreWarnings ?? []),
      { module: /smart-account-kit[\\/]dist[\\/]wallet-adapter\.js/ },
    ];
    return config;
  },
};

export default nextConfig;
