import type { Metadata } from "next";
import { publicStudioOrigin } from "../../src/studio-paths";
import { Landing } from "../landing";

export const metadata: Metadata = {
  title: "Patent Studio — Every paragraph has a source",
  description: "Turn verbatim claims and inventor-approved evidence into an editable patent draft for human review.",
  alternates: { canonical: publicStudioOrigin },
};

export default function StudioOverviewPage() {
  return <Landing publicOnly />;
}
