import assert from "node:assert/strict";
import { test } from "node:test";
import { lookupApprovalDigest, readLookupPolicy } from "../src/public-reference-approval";

const origin = "https://patent.example.test";
const config = {
  VERCEL: "1",
  VERCEL_ENV: "production",
  PATENT_PUBLIC_REFERENCES_ENABLED: "true",
  PARALLEL_API_KEY: "stub-key",
  PATENT_PARALLEL_ACCOUNT_REVIEW: "private-review-001",
  PATENT_PARALLEL_DAILY_REQUEST_LIMIT: "2",
};

test("live lookup needs explicit approval for the current production origin, server key, account review and quota", () => {
  assert.equal(readLookupPolicy(origin, config), null);
  const digest = lookupApprovalDigest(origin, config);
  assert.match(digest ?? "", /^[\da-f]{64}$/);
  const approved = { ...config, PATENT_PARALLEL_APPROVAL_SHA256: digest ?? "" };
  assert.ok(readLookupPolicy(origin, approved));
  for (const changes of [
    { VERCEL: "" }, { VERCEL_ENV: "preview" }, { PATENT_PUBLIC_REFERENCES_ENABLED: "false" },
    { PARALLEL_API_KEY: "rotated-stub-key" }, { PATENT_PARALLEL_ACCOUNT_REVIEW: "private-review-002" },
    { PATENT_PARALLEL_DAILY_REQUEST_LIMIT: "3" },
  ]) assert.equal(readLookupPolicy(origin, { ...approved, ...changes }), null);
  assert.equal(readLookupPolicy("https://staging.example.test", approved), null);
  assert.equal(lookupApprovalDigest(origin, { ...config, PATENT_PARALLEL_DAILY_REQUEST_LIMIT: "21" }), null);
});
