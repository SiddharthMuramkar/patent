import assert from "node:assert/strict";
import test from "node:test";
import {
  GOOGLE_PKCE_COOKIE_PREFIX,
  GOOGLE_PKCE_TTL_SECONDS,
  googlePkceCookieName,
  googlePkceCookieOptions,
  sanitizeReturnPathname,
  sealGooglePkceState,
  unsealGooglePkceState,
} from "../src/google-pkce";

const password = "a-very-strong-cookie-password-at-least-32-chars";
const verifier = "v".repeat(64);
const redirectUri = "https://patentxts.online/auth/google/callback";

test("seals and unseals Google PKCE state when cookie and state match", () => {
  const now = 1_700_000_000_000;
  const state = sealGooglePkceState(
    { codeVerifier: verifier, returnPathname: "/workspace?job=0c90cdea-1516-4343-ae83-a6b587df17c3", redirectUri },
    password,
    now,
  );
  const name = googlePkceCookieName(state);
  assert.match(name, new RegExp(`^${GOOGLE_PKCE_COOKIE_PREFIX}[0-9a-f]{8}$`));
  assert.deepEqual(unsealGooglePkceState(state, state, password, now + 1000), {
    codeVerifier: verifier,
    returnPathname: "/workspace?job=0c90cdea-1516-4343-ae83-a6b587df17c3",
    redirectUri,
  });
});

test("rejects mismatched cookie, tampered state, wrong key, and expired state", () => {
  const now = 1_700_000_000_000;
  const state = sealGooglePkceState(
    { codeVerifier: verifier, returnPathname: "/workspace", redirectUri },
    password,
    now,
  );
  const other = sealGooglePkceState(
    { codeVerifier: verifier, returnPathname: "/workspace", redirectUri },
    password,
    now,
  );
  assert.equal(unsealGooglePkceState(state, other, password, now + 1000), null);
  const tampered = state.slice(0, -1) + (state.endsWith("A") ? "B" : "A");
  assert.equal(unsealGooglePkceState(tampered, tampered, password, now + 1000), null);
  assert.equal(unsealGooglePkceState(state, state, "different-password-that-is-also-over-32-bytes", now + 1000), null);
  assert.equal(unsealGooglePkceState(state, state, password, now + GOOGLE_PKCE_TTL_SECONDS * 1000), null);
});

test("sanitizes returnPathname to same-origin paths only", () => {
  assert.equal(sanitizeReturnPathname("/workspace?job=abc"), "/workspace?job=abc");
  assert.equal(sanitizeReturnPathname("//evil.example/steal"), "/workspace");
  assert.equal(sanitizeReturnPathname("https://evil.example/steal"), "/workspace");
  assert.equal(sanitizeReturnPathname("/workspace\\evil"), "/workspace");
  assert.equal(sanitizeReturnPathname("/workspace\r\nSet-Cookie: bad=1"), "/workspace");
  assert.equal(sanitizeReturnPathname("/a/..//evil.com"), "/workspace");
  assert.equal(sanitizeReturnPathname("/a/b/../../..//evil.com"), "/workspace");
  assert.equal(sanitizeReturnPathname(undefined), "/workspace");
});

test("derives strict cookie flags from origin and expiry state", () => {
  assert.deepEqual(googlePkceCookieOptions("https://patentxts.online"), {
    httpOnly: true,
    sameSite: "lax",
    secure: true,
    path: "/auth/google",
    maxAge: GOOGLE_PKCE_TTL_SECONDS,
  });
  assert.deepEqual(googlePkceCookieOptions("http://localhost:3000", true), {
    httpOnly: true,
    sameSite: "lax",
    secure: false,
    path: "/auth/google",
    maxAge: 0,
  });
});
