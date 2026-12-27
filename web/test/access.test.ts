import assert from "node:assert/strict";
import test from "node:test";
import {
  authorizationFailure,
  ownerAuthorizationFailure,
  userProjectId,
  workspaceProjectId,
  type ProjectAccess,
  type UserIdentity,
} from "../src/access";
import { makeJobOperations } from "../src/jobs";
import { getWorkosConfig } from "../src/workos-config";

const origin = "https://patentxts.online";
const owner: UserIdentity = { id: "user_01OWNER", email: "owner@example.test", emailVerified: true };
const alice: UserIdentity = { id: "user_01ALICE99", email: "alice@example.test", emailVerified: true };
const bob: UserIdentity = { id: "user_01BOB88", email: "bob@example.test", emailVerified: true };
const openAccess: ProjectAccess = {
  origin,
  accessMode: "open",
  ownerEmail: owner.email,
  projectId: "patent-pilot",
};

test("open mode isolates every verified user to their deterministic personal workspace while preserving owner project", () => {
  assert.equal(userProjectId("user_01ALICE99"), "u-01alice99");
  assert.equal(workspaceProjectId(openAccess, owner), "patent-pilot");
  assert.equal(workspaceProjectId(openAccess, alice), "u-01alice99");
  assert.equal(workspaceProjectId(openAccess, bob), "u-01bob88");

  assert.equal(authorizationFailure(openAccess, alice, "u-01alice99"), null);
  assert.equal(authorizationFailure(openAccess, bob, "u-01bob88"), null);
  assert.equal(authorizationFailure(openAccess, owner, "patent-pilot"), null);

  // Cross-user isolation returns 404
  assert.equal(authorizationFailure(openAccess, alice, "u-01bob88"), 404);
  assert.equal(authorizationFailure(openAccess, alice, "patent-pilot"), 404);
  assert.equal(authorizationFailure(openAccess, bob, "u-01alice99"), 404);
  assert.equal(authorizationFailure(openAccess, owner, "u-01alice99"), 404);

  // Unauthenticated / unverified / missing-id enforcement
  assert.equal(authorizationFailure(openAccess, null, "u-01alice99"), 401);
  assert.equal(authorizationFailure(openAccess, { ...alice, emailVerified: false }, "u-01alice99"), 403);
  assert.equal(authorizationFailure(openAccess, { email: "noid@example.test", emailVerified: true }, "u-noid"), 403);
});

test("ownerAuthorizationFailure stays owner-only even in open mode", () => {
  assert.equal(ownerAuthorizationFailure(openAccess, owner), null);
  assert.equal(ownerAuthorizationFailure(openAccess, alice), 403);
  assert.equal(ownerAuthorizationFailure(openAccess, { ...owner, emailVerified: false }), 403);
  assert.equal(ownerAuthorizationFailure(openAccess, null), 401);
});

test("open mode job operations block cross-tenant reads and writes before touching storage", async () => {
  const operations = makeJobOperations(openAccess, async () => alice, () => {
    throw new Error("Cross-tenant call must not touch storage.");
  });
  const jobId = "0c90cdea-1516-4343-ae83-a6b587df17c3";
  assert.equal((await operations.status("u-01bob88", jobId)).status, 404);
  assert.equal((await operations.review("u-01bob88", jobId)).status, 404);
  assert.equal((await operations.download("u-01bob88", jobId)).status, 404);
  assert.equal((await operations.evidence("u-01bob88", jobId)).status, 404);
  assert.equal((await operations.submit(new Request(`${origin}/api/projects/u-01bob88/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: "{}",
  }), "u-01bob88")).status, 404);
});

test("getWorkosConfig accepts open mode without invite-only flag or owner email and fails closed on misconfig", () => {
  const keys = [
    "PATENT_ORIGIN",
    "PATENT_ACCESS_MODE",
    "PATENT_WORKOS_INVITE_ONLY",
    "PATENT_OWNER_EMAIL",
    "PATENT_PROJECT_ID",
    "WORKOS_CLIENT_ID",
    "WORKOS_COOKIE_PASSWORD",
    "NEXT_PUBLIC_WORKOS_REDIRECT_URI",
    "WORKOS_API_KEY",
    "VERCEL",
  ] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    process.env.PATENT_ORIGIN = "https://patentxts.online";
    process.env.PATENT_ACCESS_MODE = "open";
    process.env.WORKOS_CLIENT_ID = "client_01TEST";
    process.env.WORKOS_COOKIE_PASSWORD = "p".repeat(32);
    process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI = "https://patentxts.online/callback";

    assert.deepEqual(getWorkosConfig(), {
      origin: "https://patentxts.online",
      accessMode: "open",
      clientId: "client_01TEST",
      redirectUri: "https://patentxts.online/callback",
      googleRedirectUri: "https://patentxts.online/auth/google/callback",
    });

    process.env.WORKOS_API_KEY = "sk_forbidden_in_public_client";
    assert.equal(getWorkosConfig(), null);
    delete process.env.WORKOS_API_KEY;

    delete process.env.PATENT_ACCESS_MODE;
    assert.equal(getWorkosConfig(), null);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
