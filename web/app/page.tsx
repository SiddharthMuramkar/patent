import type { Metadata } from "next";
import { Landing } from "./landing";

export const metadata: Metadata = {
  title: "Patent Studio — Every paragraph has a source",
  description: "Turn verbatim claims and inventor-approved evidence into an editable patent draft for human review.",
};

export default function Page() {
  return <Landing />;
}
