import type { NextConfig } from "next";

const appOrigin = process.env.APP_ORIGIN?.trim().replace(/\/$/, "") ?? "";

const nextConfig: NextConfig = {
  turbopack: {},
  async headers() {
    if (!appOrigin) return [];
    return [{
      source: "/api/:path*",
      headers: [
        { key: "Access-Control-Allow-Origin", value: appOrigin },
        { key: "Access-Control-Allow-Methods", value: "GET, POST, OPTIONS" },
        { key: "Access-Control-Allow-Headers", value: "Content-Type, Authorization" },
        { key: "Access-Control-Max-Age", value: "86400" },
        { key: "Vary", value: "Origin" },
      ],
    }];
  },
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
