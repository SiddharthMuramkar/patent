import type { ProjectAccess } from "./access";
import { emailPattern, projectIdPattern } from "./access";

export type WorkosConfig = ProjectAccess & { redirectUri: string };

export function getWorkosConfig(): WorkosConfig | null {
  try {
    const url = new URL(process.env.PATENT_ORIGIN ?? "");
    const localHttp = !process.env.VERCEL && url.hostname === "localhost" && url.protocol === "http:";
    const ownerEmail = process.env.PATENT_OWNER_EMAIL;
    const projectId = process.env.PATENT_PROJECT_ID;
    const redirectUri = `${url.origin}/callback`;
    if (
      url.href !== `${url.origin}/` || (url.protocol !== "https:" && !localHttp) ||
      !ownerEmail || !emailPattern.test(ownerEmail) || !projectId || !projectIdPattern.test(projectId) ||
      !process.env.WORKOS_CLIENT_ID || (process.env.WORKOS_COOKIE_PASSWORD?.length ?? 0) < 32 ||
      process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI !== redirectUri ||
      process.env.PATENT_WORKOS_INVITE_ONLY !== "confirmed" ||
      process.env.WORKOS_API_KEY || process.env.WORKOS_CLAIM_TOKEN || process.env.WORKOS_COOKIE_DOMAIN ||
      process.env.WORKOS_API_HOSTNAME || process.env.WORKOS_API_HTTPS || process.env.WORKOS_API_PORT ||
      process.env.WORKOS_ISSUER
    ) return null;
    return { origin: url.origin, redirectUri, ownerEmail, projectId };
  } catch {
    return null;
  }
}
