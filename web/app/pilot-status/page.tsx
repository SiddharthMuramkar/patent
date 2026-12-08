import type { Metadata } from "next";
import { StudioGate } from "../studio-shell";

export const metadata: Metadata = { title: "Pilot status · Patent Studio" };

export default function PilotStatusPage() {
  return <StudioGate state="public-only" />;
}
