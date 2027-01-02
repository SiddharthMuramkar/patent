import type { AccessMode, ProjectAccess } from "./access";
import { emailPattern, projectIdPattern } from "./access";
import { isLocalDevAllowed } from "./api-guard";

export type WorkosConfig = ProjectAccess & {
  accessMode: AccessMode;
  clientId: string;
  redirectUri: string;
  googleRedirectUri: string;
};

function resolveAccessMode(): AccessMode | null {
  const explicit = process.env.PATENT_ACCESS_MODE?.trim().toLowerCase();
  if (explicit === "open" || explicit === "invite-only") return explicit;
  if (!explicit && process.env.PATENT_WORKOS_INVITE_ONLY === "confirmed") return "invite-only";
  return null;
}

export function getWorkosConfig(): WorkosConfig | null {
  try {
    const accessMode = resolveAccessMode();
    if (!accessMode) return null;
    const url = new URL(process.env.PATENT_ORIGIN ?? "");
    const localHttp =
      !process.env.VERCEL &&
      (url.hostname === "localhost" || (isLocalDevAllowed() && url.hostname === "127.0.0.1")) &&
      url.protocol === "http:";
    const rawOwnerEmail = process.env.PATENT_OWNER_EMAIL?.trim() || undefined;
    const rawProjectId = process.env.PATENT_PROJECT_ID?.trim() || undefined;
    const clientId = process.env.WORKOS_CLIENT_ID?.trim();
    const redirectUri = `${url.origin}/callback`;
    const googleRedirectUri = `${url.origin}/auth/google/callback`;
    if (
      url.href !== `${url.origin}/` || (url.protocol !== "https:" && !localHttp) ||
      !clientId || (process.env.WORKOS_COOKIE_PASSWORD?.length ?? 0) < 32 ||
      process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI !== redirectUri ||
      process.env.WORKOS_API_KEY || process.env.WORKOS_CLAIM_TOKEN || process.env.WORKOS_COOKIE_DOMAIN ||
      process.env.WORKOS_API_HOSTNAME || process.env.WORKOS_API_HTTPS || process.env.WORKOS_API_PORT ||
      process.env.WORKOS_ISSUER
    ) return null;
    if (accessMode === "invite-only") {
      if (
        process.env.PATENT_WORKOS_INVITE_ONLY !== "confirmed" ||
        !rawOwnerEmail || !emailPattern.test(rawOwnerEmail) ||
        !rawProjectId || !projectIdPattern.test(rawProjectId)
      ) return null;
    } else {
      if (rawOwnerEmail && !emailPattern.test(rawOwnerEmail)) return null;
      if (rawProjectId && !projectIdPattern.test(rawProjectId)) return null;
    }
    return {
      origin: url.origin,
      accessMode,
      clientId,
      redirectUri,
      googleRedirectUri,
      ...(rawOwnerEmail ? { ownerEmail: rawOwnerEmail } : {}),
      ...(rawProjectId ? { projectId: rawProjectId } : {}),
    };
  } catch {
    return null;
  }
}
