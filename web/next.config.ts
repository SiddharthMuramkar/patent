import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  logging: { incomingRequests: false },
  transpilePackages: ["@workos-inc/authkit-nextjs"],
  // AuthKit's default exception logging can include provider details.
  compiler: { removeConsole: true },
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
      ],
    }];
  },
};
export default config;
