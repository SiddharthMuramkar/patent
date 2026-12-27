export const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const publicStudioOrigin = "https://patentxts.online";
export const legacyPilotHost = "patent-drafting-pilot.vercel.app";

export type AuthErrorCode = "cancelled" | "google_unavailable" | "auth_failed" | "session_expired";

const validAuthErrors = new Set<AuthErrorCode>([
  "cancelled",
  "google_unavailable",
  "auth_failed",
  "session_expired",
]);

export function trackingJob(value: string | string[] | null | undefined): string | undefined {
  return typeof value === "string" && jobIdPattern.test(value) ? value : undefined;
}

export function queryTrackingJob(query: URLSearchParams): string | undefined {
  const jobs = query.getAll("job");
  return jobs.length === 1 ? trackingJob(jobs[0]) : undefined;
}

export function authErrorCode(value: string | string[] | null | undefined): AuthErrorCode | undefined {
  return typeof value === "string" && validAuthErrors.has(value as AuthErrorCode)
    ? (value as AuthErrorCode)
    : undefined;
}

export function workspacePath(job?: string): string {
  return trackingJob(job) ? "/workspace?job=" + job : "/workspace";
}

export function signInPath(job?: string, error?: AuthErrorCode): string {
  const params = new URLSearchParams();
  const safeJob = trackingJob(job);
  if (safeJob) params.set("job", safeJob);
  if (error) params.set("error", error);
  const query = params.toString();
  return query ? `/sign-in?${query}` : "/sign-in";
}

export function signUpPath(job?: string, error?: AuthErrorCode): string {
  const params = new URLSearchParams();
  const safeJob = trackingJob(job);
  if (safeJob) params.set("job", safeJob);
  if (error) params.set("error", error);
  const query = params.toString();
  return query ? `/sign-up?${query}` : "/sign-up";
}

export function googleAuthPath(job?: string): string {
  return trackingJob(job) ? "/auth/google?job=" + job : "/auth/google";
}

export function authStartPath(mode: "sign-in" | "sign-up", job?: string): string {
  const params = new URLSearchParams({ mode });
  const safeJob = trackingJob(job);
  if (safeJob) params.set("job", safeJob);
  return `/auth/start?${params.toString()}`;
}

// Only browser pages can migrate to the canonical origin, not callbacks, APIs, or mutations.
export function studioPageRedirect(url: URL, authOrigin?: string, canonicalOrigin?: string): URL | undefined {
  const { pathname, hostname, searchParams } = url;
  const job = queryTrackingJob(searchParams);
  const moved = hostname === legacyPilotHost && canonicalOrigin && canonicalOrigin === authOrigin &&
    canonicalOrigin !== url.origin;
  const target = moved ? canonicalOrigin : url.origin;

  if (pathname === "/" && job) return new URL(workspacePath(job), target);
  if (moved) {
    if (pathname === "/" || pathname === "/public-references") return new URL(pathname, target);
    if (pathname === "/workspace") return new URL(workspacePath(job), target);
    if (pathname === "/sign-in") return new URL(signInPath(job), target);
    if (pathname === "/sign-up") return new URL(signUpPath(job), target);
  }
}

// Guard legacy unconfigured hostnames without blocking the active production domain.
export function isStudioPublicOnly(url: URL, authOrigin?: string, canonicalOrigin?: string): boolean {
  return (url.hostname === "shipped-it.dev" || url.hostname === "www.shipped-it.dev") &&
    (url.origin !== authOrigin || canonicalOrigin !== authOrigin);
}
