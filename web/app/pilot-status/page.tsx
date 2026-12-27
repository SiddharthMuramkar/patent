import type { Metadata } from "next";
import { StudioGate } from "../studio-shell";

export const metadata: Metadata = {
  title: "Studio status · Patent Studio",
  robots: { index: false, follow: false },
};

export default function PilotStatusPage() {
  return <StudioGate state="public-only" />;
}
