import { createHash } from "node:crypto";
import { parallelSearchEndpoint, parallelSearchSettings, type LookupPolicy } from "./public-references";

type Env = Readonly<Record<string, string | undefined>>;

const approvalVersion = "public-reference-approval-v1";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function approvalInputs(origin: string, env: Env) {
  const apiKey = env.PARALLEL_API_KEY;
  const limit = env.PATENT_PARALLEL_DAILY_REQUEST_LIMIT ?? "";
  const accountReview = env.PATENT_PARALLEL_ACCOUNT_REVIEW ?? "";
  if (!origin.startsWith("https://") || !apiKey || !/^[!-~]+$/.test(apiKey) ||
      !/^(?:[1-9]|1[0-9]|20)$/.test(limit) || !/^[A-Za-z0-9._-]{8,100}$/.test(accountReview)) return null;
  const dailyLimit = Number(limit);
  return {
    apiKey,
    dailyLimit,
    approval: sha256(JSON.stringify([
      approvalVersion, origin, parallelSearchEndpoint, parallelSearchSettings,
      accountReview, dailyLimit, sha256(apiKey),
    ])),
  };
}

export function lookupApprovalDigest(origin: string, env: Env = process.env): string | null {
  return approvalInputs(origin, env)?.approval ?? null;
}

export function readLookupPolicy(origin: string, env: Env = process.env): LookupPolicy | null {
  if (env.VERCEL !== "1" || env.VERCEL_ENV !== "production" ||
      env.PATENT_PUBLIC_REFERENCES_ENABLED !== "true") return null;
  const settings = approvalInputs(origin, env);
  return settings && env.PATENT_PARALLEL_APPROVAL_SHA256 === settings.approval ? settings : null;
}
