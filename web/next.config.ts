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
    }, {
      // A native same-origin POST needs its Origin for CSRF validation.
      // Keep /callback and its authorization query on no-referrer.
      source: "/:page(workspace|public-references|sign-in|sign-up)",
      headers: [{ key: "Referrer-Policy", value: "same-origin" }],
    }];
  },
};
export default config;
