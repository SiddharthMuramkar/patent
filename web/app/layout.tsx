import type { Metadata } from "next";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import "./globals.css";

const geist = localFont({ src: "./fonts/geist.woff2", weight: "400 700", variable: "--font-ui", display: "swap" });
const newsreader = localFont({
  src: [
    { path: "./fonts/newsreader.woff2", weight: "400 600", style: "normal" },
    { path: "./fonts/newsreader-italic.woff2", weight: "400 600", style: "italic" },
  ],
  variable: "--font-editorial",
  display: "swap",
  fallback: ["Georgia", "serif"],
  adjustFontFallback: "Times New Roman",
});
const geistMono = localFont({
  src: "./fonts/geist-mono.woff2", weight: "400 600", variable: "--font-technical", display: "swap",
  preload: false, fallback: ["ui-monospace", "monospace"], adjustFontFallback: false,
});

export const metadata: Metadata = {
  metadataBase: new URL("https://patentxts.online"),
  title: "Patent Studio",
  description: "A workspace for evidence-grounded patent drafts. For human review, not for filing.",
  openGraph: {
    title: "Patent Studio — Every paragraph has a source",
    description: "Turn verbatim claims and inventor-approved evidence into an editable patent draft for human review.",
    siteName: "Patent Studio",
    type: "website",
  },
  icons: { icon: "/studio-mark.svg", apple: "/studio-mark.svg" },
};

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en" className={[geist.variable, newsreader.variable, geistMono.variable].join(" ")}><body>{children}</body></html>;
}
