export const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const publicStudioOrigin = "https://shipped-it.dev";
export const legacyPilotHost = "patent-drafting-pilot.vercel.app";

export function trackingJob(value: string | string[] | null | undefined): string | undefined {
  return typeof value === "string" && jobIdPattern.test(value) ? value : undefined;
}

export function queryTrackingJob(query: URLSearchParams): string | undefined {
  const jobs = query.getAll("job");
  return jobs.length === 1 ? trackingJob(jobs[0]) : undefined;
}

export function workspacePath(job?: string): string {
  return trackingJob(job) ? "/workspace?job=" + job : "/workspace";
}

export function signInPath(job?: string): string {
  return trackingJob(job) ? "/sign-in?job=" + job : "/sign-in";
}

// Only browser pages can migrate to the new origin, not callbacks, APIs, or mutations.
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
  }
}

// Publishing the frontend does not enable the owner workspace or OAuth on the new hostname.
export function isStudioPublicOnly(url: URL, authOrigin?: string, canonicalOrigin?: string): boolean {
  return (url.hostname === "shipped-it.dev" || url.hostname === "www.shipped-it.dev") &&
    (url.origin !== publicStudioOrigin || authOrigin !== publicStudioOrigin || canonicalOrigin !== publicStudioOrigin);
}
