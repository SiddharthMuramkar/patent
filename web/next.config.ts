import type { NextConfig } from "next";

const sameOriginRoutes =
  "workspace|onboarding|matters|search|docket|compliance|settings|public-references|sign-in|sign-up";

const wordAddinCsp = [
  "default-src 'none'",
  "script-src 'self' https://appsforoffice.microsoft.com",
  "connect-src 'self' https://api.workos.com https://appsforoffice.microsoft.com",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "frame-src 'none'",
  "frame-ancestors 'self' https://*.office.com https://*.office365.com https://*.sharepoint.com",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const config: NextConfig = {
  poweredByHeader: false,
  logging: { incomingRequests: false },
  transpilePackages: ["@workos-inc/authkit-nextjs"],
  // AuthKit's default exception logging can include provider details.
  compiler: { removeConsole: true },
  async redirects() {
    return [
      {
        source: "/privacy",
        destination: "/legal/privacy",
        permanent: true,
      },
    ];
  },
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Content-Type-Options", value: "nosniff" },
      ],
    }, {
      source: "/((?!word-addin(?:/|$)).*)",
      headers: [
        { key: "X-Frame-Options", value: "DENY" },
      ],
    }, {
      // A native same-origin POST needs its Origin for CSRF validation.
      // Keep /callback and its authorization query on no-referrer.
      source: `/:page(${sameOriginRoutes})`,
      headers: [{ key: "Referrer-Policy", value: "same-origin" }],
    }, {
      source: `/:page(${sameOriginRoutes})/:path*`,
      headers: [{ key: "Referrer-Policy", value: "same-origin" }],
    }, {
      source: "/word-addin",
      headers: [
        { key: "Content-Security-Policy", value: wordAddinCsp },
        { key: "Referrer-Policy", value: "same-origin" },
      ],
    }, {
      source: "/word-addin/:path*",
      headers: [
        { key: "Content-Security-Policy", value: wordAddinCsp },
        { key: "Referrer-Policy", value: "same-origin" },
      ],
    }];
  },
};
export default config;
