import assert from "node:assert/strict";
import { test } from "node:test";
import { makePublicReferenceLookup, type LookupPolicy } from "../src/public-references";

const origin = "https://patent.example.test";
const owner = { email: "owner@example.test", emailVerified: true };
const access = { origin, projectId: "pilot", ownerEmail: owner.email };
const query = "NIST thermocouple reference tables";
const confirmation = { query, publicOnly: true, confirmed: true };
const request = (body: unknown = confirmation, requestOrigin = origin) => new Request(`${origin}/api/public-references`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: requestOrigin },
  body: JSON.stringify(body),
});
const testPolicy: LookupPolicy = { apiKey: "stub-key", dailyLimit: 2, approval: "stub-approval" };

test("Public references is disabled without approval; a direct confirmed POST does not reserve or send", async () => {
  const lookup = makePublicReferenceLookup({
    access,
    identity: async () => owner,
    policy: () => null,
    reserve: async () => assert.fail("disabled lookup must not charge quota"),
    send: async () => assert.fail("disabled lookup must not call Parallel"),
  });
  const response = await lookup(request());
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), { error: "Public references are disabled." });
});

test("open self-serve access mode still restricts public references to the verified owner", async () => {
  const openAccess = { ...access, accessMode: "open" as const };
  const lookup = makePublicReferenceLookup({
    access: openAccess,
    identity: async () => ({ id: "user_01GUEST", email: "member@example.test", emailVerified: true }),
    policy: () => testPolicy,
    reserve: async () => assert.fail("non-owner must not charge quota"),
    send: async () => assert.fail("non-owner must not call Parallel"),
  });
  const response = await lookup(request());
  assert.equal(response.status, 403);
});

test("one confirmed public query goes unmodified to Parallel; only original-source links come back", async () => {
  const exact = "  NIST thermocouple reference tables · °C  ";
  let sends = 0;
  const lookup = makePublicReferenceLookup({
    access,
    identity: async () => owner,
    policy: () => testPolicy,
    reserve: async (limit) => {
      assert.equal(limit, 2);
      return true;
    },
    send: async (url, options) => {
      sends++;
      assert.equal(url, "https://api.parallel.ai/v1/search");
      assert.equal(options?.method, "POST");
      assert.equal(options?.cache, "no-store");
      assert.equal(options?.redirect, "error");
      assert.equal(new Headers(options?.headers).get("x-api-key"), "stub-key");
      assert.deepEqual(JSON.parse(String(options?.body)), {
        search_queries: [exact],
        mode: "fast",
        max_chars_total: 500,
        advanced_settings: { max_results: 5 },
      });
      return Response.json({
        search_id: "ignored",
        session_id: "ignored",
        results: [
          { title: "NIST source", url: "https://www.nist.gov/source", excerpts: ["never returned"] },
          { title: "unsafe", url: "javascript:alert(1)" },
        ],
      });
    },
  });

  const response = await lookup(request({ ...confirmation, query: exact }));
  assert.equal(sends, 1);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), { results: [{ title: "NIST source", url: "https://www.nist.gov/source" }] });
});

test("direct lookup requires the signed-in verified owner, the pilot origin and explicit confirmation of a single query", async () => {
  for (const [identity, expected] of [
    [null, 401],
    [{ ...owner, emailVerified: false }, 403],
    [{ ...owner, email: "guest@example.test" }, 403],
    [owner, 422],
  ] as const) {
    const lookup = makePublicReferenceLookup({
      access,
      identity: async () => identity,
      policy: () => testPolicy,
      reserve: async () => assert.fail("unconfirmed or unauthorized input must not charge quota"),
      send: async () => assert.fail("unconfirmed or unauthorized input must not go to Parallel"),
    });
    assert.equal((await lookup(request({ query }))).status, expected);
    if (!identity || expected !== 422) continue;
    assert.equal((await lookup(request(confirmation, "https://elsewhere.example.test"))).status, 403);
    for (const input of [
      { ...confirmation, confirmed: false }, { ...confirmation, publicOnly: false },
      { ...confirmation, projectId: "pilot" }, { ...confirmation, objective: query },
      { ...confirmation, query: [query, "another"] }, { ...confirmation, query: "" },
      { ...confirmation, query: "お".repeat(257) },
    ]) assert.equal((await lookup(request(input))).status, 422);
    assert.equal((await lookup(request({ ...confirmation, query: "お".repeat(2000) }))).status, 413);
  }
});

test("quota exhaustion, quota failure and approval changes prevent sends; a provider failure does not retry", async () => {
  for (const [scenario, status, expectedSends] of [
    ["limit", 429, 0], ["quota failure", 503, 0], ["revoked", 503, 0], ["changed", 503, 0], ["outage", 503, 1],
  ] as const) {
    let current: LookupPolicy | null = testPolicy;
    let sends = 0;
    const lookup = makePublicReferenceLookup({
      access,
      identity: async () => owner,
      policy: () => current,
      reserve: async () => {
        if (scenario === "revoked") current = null;
        if (scenario === "changed") current = { ...testPolicy, approval: "different-approval" };
        if (scenario === "quota failure") throw new Error(query);
        return scenario !== "limit";
      },
      send: async () => {
        sends++;
        throw new Error(query);
      },
    });
    const response = await lookup(request());
    assert.equal(response.status, status);
    assert.equal(sends, expectedSends);
    assert.doesNotMatch(await response.text(), /NIST|thermocouple/);
  }
});
