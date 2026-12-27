import assert from "node:assert/strict";
import test from "node:test";
import {
  authErrorCode,
  authStartPath,
  googleAuthPath,
  isStudioPublicOnly,
  queryTrackingJob,
  signInPath,
  signUpPath,
  studioPageRedirect,
  workspacePath,
} from "../src/studio-paths";

const apex = "https://patentxts.online";
const old = "https://patent-drafting-pilot.vercel.app";
const id = "0c90cdea-1516-4343-ae83-a6b587df17c3";

test("legacy tracking URLs land on the same revision, never the landing page", () => {
  assert.equal(studioPageRedirect(new URL("/?job=" + id, apex))?.href, apex + "/workspace?job=" + id);
  assert.equal(studioPageRedirect(new URL("/?job=" + id, old), apex, apex)?.href, apex + "/workspace?job=" + id);
  assert.equal(studioPageRedirect(new URL("/workspace?job=" + id, old), apex, apex)?.href, apex + "/workspace?job=" + id);
  assert.equal(studioPageRedirect(new URL("/sign-in?job=" + id, old), apex, apex)?.href, apex + "/sign-in?job=" + id);
  assert.equal(studioPageRedirect(new URL("/sign-up?job=" + id, old), apex, apex)?.href, apex + "/sign-up?job=" + id);
});

test("only a single valid job ID crosses the sign-in and redirect boundary", () => {
  const duplicate = new URLSearchParams("job=" + id + "&job=" + id);
  assert.equal(queryTrackingJob(duplicate), undefined);
  assert.equal(studioPageRedirect(new URL("/?" + duplicate, apex)), undefined);
  assert.equal(studioPageRedirect(new URL("/workspace?job=%2F%2Fother.invalid", old), apex, apex)?.href, apex + "/workspace");
  assert.equal(workspacePath("https://other.invalid"), "/workspace");
  assert.equal(workspacePath(id), "/workspace?job=" + id);
  assert.equal(signInPath(id, "cancelled"), `/sign-in?job=${id}&error=cancelled`);
  assert.equal(signUpPath(id), `/sign-up?job=${id}`);
  assert.equal(googleAuthPath(id), `/auth/google?job=${id}`);
  assert.equal(authStartPath("sign-up", id), `/auth/start?mode=sign-up&job=${id}`);
  assert.equal(authErrorCode("cancelled"), "cancelled");
  assert.equal(authErrorCode("javascript:alert(1)"), undefined);
});

test("callbacks, project API requests and arbitrary hosts aren't migrated", () => {
  for (const path of ["/callback?code=redacted", "/auth/google/callback?code=redacted", "/api/projects/pilot/jobs", "/sign-out", "/studio-mark.svg"]) {
    assert.equal(studioPageRedirect(new URL(path, old), apex, apex), undefined);
  }
  assert.equal(studioPageRedirect(new URL("https://preview.invalid/workspace"), apex, apex), undefined);
});

test("legacy links stay on Patent until the configured apex is explicitly verified", () => {
  const legacyWorkspace = new URL("/workspace?job=" + id, old);
  assert.equal(studioPageRedirect(legacyWorkspace, apex), undefined);
  assert.equal(studioPageRedirect(legacyWorkspace, apex, "https://wrong.example"), undefined);
  assert.equal(studioPageRedirect(new URL("/?job=" + id, old), apex)?.href, old + "/workspace?job=" + id);
});

test("patentxts.online is never blocked as public-only while unconfigured shipped-it.dev remains guarded", () => {
  assert.equal(isStudioPublicOnly(new URL(apex), apex, apex), false);
  assert.equal(isStudioPublicOnly(new URL("https://shipped-it.dev"), apex, apex), true);
});
