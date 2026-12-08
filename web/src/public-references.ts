import { authorizationFailure, type ProjectAccess, type ReadIdentity } from "./access";
import { validPublicQuery, type ReferenceHit } from "./public-reference-contract";

export const parallelSearchEndpoint = "https://api.parallel.ai/v1/search";
export const parallelSearchSettings = {
  mode: "fast",
  max_chars_total: 500,
  advanced_settings: { max_results: 5 },
} as const;

export type LookupPolicy = { apiKey: string; dailyLimit: number; approval: string };
type Dependencies = {
  access: ProjectAccess | null;
  identity: ReadIdentity;
  policy: () => LookupPolicy | null;
  reserve: (dailyLimit: number) => Promise<boolean>;
  send: typeof fetch;
};

const reply = (status: number, body: unknown) => Response.json(body, {
  status,
  headers: { "cache-control": "private, no-store" },
});
const unavailable = () => reply(503, { error: "Public references are unavailable. Drafting is unaffected." });
const disabled = () => reply(503, { error: "Public references are disabled." });
const overLimit = Symbol("body_over_limit");

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

async function readBoundedJson(message: Request | Response, limit: number): Promise<unknown> {
  if (Number(message.headers.get("content-length")) > limit) {
    await message.body?.cancel().catch(() => {});
    throw overLimit;
  }
  const reader = message.body?.getReader();
  if (!reader) throw new Error("body_required");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw overLimit;
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function originalSources(payload: unknown): ReferenceHit[] {
  if (!record(payload) || !Array.isArray(payload.results)) throw new Error("invalid_parallel_response");
  const hits = new Map<string, ReferenceHit>();
  for (const hit of payload.results) {
    if (!record(hit) || typeof hit.url !== "string" || hit.url.length > 2_048 ||
        !/^https?:\/\//i.test(hit.url) || /[\u0000-\u0020\u007f]/u.test(hit.url)) continue;
    try {
      const url = new URL(hit.url);
      if (url.username || url.password) continue;
      if (!hits.has(hit.url)) hits.set(hit.url, {
        url: hit.url,
        title: typeof hit.title === "string" && hit.title.trim() ? hit.title.slice(0, 250) : url.hostname,
      });
      if (hits.size >= parallelSearchSettings.advanced_settings.max_results) break;
    } catch {
      continue;
    }
  }
  return [...hits.values()];
}

export function makePublicReferenceLookup({ access, identity, policy, reserve, send }: Dependencies) {
  return async (request: Request): Promise<Response> => {
    try {
      if (!access) return unavailable();
      // This verifies the owner without accepting any project ID in the request.
      const denied = authorizationFailure(access, await identity(), access.projectId);
      if (denied) return reply(denied, { error: denied === 401 ? "Sign in to continue." : "Public references are restricted to the verified owner." });
      if (request.headers.get("origin") !== access.origin) return reply(403, { error: "Confirm from the pilot site." });
      const approved = policy();
      if (!approved) return disabled();
      if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
          request.headers.has("content-encoding")) return reply(415, { error: "Use an uncompressed JSON confirmation." });

      let input: unknown;
      try {
        input = await readBoundedJson(request, 4_096);
      } catch (error) {
        return error === overLimit ? reply(413, { error: "The lookup request is too large." })
          : reply(400, { error: "The lookup request is not valid JSON." });
      }
      if (!record(input) || Object.keys(input).length !== 3 || !validPublicQuery(input.query) ||
          input.confirmed !== true || input.publicOnly !== true) {
        return reply(422, { error: "Review and confirm one already-public, non-sensitive query." });
      }
      if (!await reserve(approved.dailyLimit)) return reply(429, { error: "The daily lookup limit has been reached. Try after midnight UTC." });

      const current = policy();
      if (!current || current.approval !== approved.approval || current.apiKey !== approved.apiKey ||
          current.dailyLimit !== approved.dailyLimit) return disabled();
      const response = await send(parallelSearchEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": current.apiKey },
        body: JSON.stringify({ search_queries: [input.query], ...parallelSearchSettings }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return unavailable();
      }
      return reply(200, { results: originalSources(await readBoundedJson(response, 64 * 1024)) });
    } catch {
      // Do not emit raw provider, database, identity, or parsing errors.
      return unavailable();
    }
  };
}
