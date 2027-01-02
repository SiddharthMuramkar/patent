import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

export const GOOGLE_PKCE_COOKIE_PREFIX = "ps-google-pkce-";
export const GOOGLE_PKCE_TTL_SECONDS = 600;
export const MAX_GOOGLE_PKCE_COOKIES = 5;

const HKDF_SALT = Buffer.from("patent-studio-google-pkce-salt-v1", "utf8");
const HKDF_INFO = Buffer.from("patent-studio-google-pkce-v1", "utf8");
const AAD = Buffer.from("patent-studio-google-pkce-aead-v1", "utf8");
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type GooglePkcePayload = {
  codeVerifier: string;
  returnPathname: string;
  redirectUri: string;
};

type SealedGooglePkceRecord = GooglePkcePayload & {
  v: 1;
  nonce: string;
  exp: number;
};

function deriveKey(password: string): Buffer {
  if (password.length < 32) {
    throw new Error("Cookie password must be at least 32 characters.");
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(password, "utf8"), HKDF_SALT, HKDF_INFO, 32));
}

export function sanitizeReturnPathname(value: string | null | undefined, fallback = "/workspace"): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\u0000-\u001f\u007f\\]/.test(value)) {
    return fallback;
  }
  try {
    const parsed = new URL(value, "https://patentxts.online");
    if (
      parsed.origin !== "https://patentxts.online" ||
      !parsed.pathname.startsWith("/") ||
      parsed.pathname.startsWith("//")
    ) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return fallback;
  }
}

export function googlePkceCookieName(state: string): string {
  const hash = createHash("sha256").update(state, "utf8").digest("hex").slice(0, 8);
  return `${GOOGLE_PKCE_COOKIE_PREFIX}${hash}`;
}

export function sealGooglePkceState(
  payload: GooglePkcePayload,
  password: string,
  nowMs = Date.now(),
): string {
  const key = deriveKey(password);
  const iv = randomBytes(IV_BYTES);
  const record: SealedGooglePkceRecord = {
    v: 1,
    nonce: randomBytes(16).toString("base64url"),
    codeVerifier: payload.codeVerifier,
    returnPathname: sanitizeReturnPathname(payload.returnPathname),
    redirectUri: payload.redirectUri,
    exp: nowMs + GOOGLE_PKCE_TTL_SECONDS * 1000,
  };
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(record), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64url");
}

export function unsealGooglePkceState(
  state: string,
  cookieValue: string,
  password: string,
  nowMs = Date.now(),
): GooglePkcePayload | null {
  if (!state || !cookieValue || password.length < 32) return null;
  const stateBuf = Buffer.from(state, "utf8");
  const cookieBuf = Buffer.from(cookieValue, "utf8");
  if (stateBuf.length !== cookieBuf.length || !timingSafeEqual(stateBuf, cookieBuf)) {
    return null;
  }
  try {
    const raw = Buffer.from(state, "base64url");
    // Reject non-canonical base64url encodings so trailing padding-bit tampering is detected.
    if (raw.toString("base64url") !== state) return null;
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", deriveKey(password), iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plaintext) as Partial<SealedGooglePkceRecord>;
    if (
      parsed.v !== 1 ||
      typeof parsed.nonce !== "string" || parsed.nonce.length < 16 ||
      typeof parsed.codeVerifier !== "string" || parsed.codeVerifier.length < 43 ||
      typeof parsed.redirectUri !== "string" || !parsed.redirectUri ||
      typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp) || parsed.exp <= nowMs
    ) {
      return null;
    }
    return {
      codeVerifier: parsed.codeVerifier,
      returnPathname: sanitizeReturnPathname(parsed.returnPathname),
      redirectUri: parsed.redirectUri,
    };
  } catch {
    return null;
  }
}

export function googlePkceCookieOptions(origin: string, expired = false) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: origin.startsWith("https://"),
    path: "/auth/google",
    maxAge: expired ? 0 : GOOGLE_PKCE_TTL_SECONDS,
  };
}
