import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getRuntimeStatus } from "../../src/matter-workflows";
import { signInPath } from "../../src/studio-paths";
import { AppShell } from "../components/AppShell";
import { readStudioSession } from "../studio-session";
import { SearchSandboxClient } from "./search-sandbox-client";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Air-Gapped Search Sandbox · Patent Studio",
  robots: { index: false, follow: false },
};

export default async function SearchPage() {
  const session = await readStudioSession();
  if (session.state !== "authenticated") redirect(signInPath());
  return (
    <AppShell user={session.user} runtime={getRuntimeStatus()}>
      <SearchSandboxClient />
    </AppShell>
  );
}
