import { createHash, randomBytes } from "node:crypto";

export const WORD_API_MIN_VERSION = "1.6";
export const MICROSOFT_OFFICE_JS_CDN = "https://appsforoffice.microsoft.com/lib/1/hosted/office.js";
export const WORD_REVIEW_WATERMARK = "REVIEW — NOT FOR FILING";

export type HostPlatform =
  | "windows-webview2"
  | "windows-legacy"
  | "mac"
  | "web"
  | "ipad"
  | "mobile"
  | "unknown";

export type OfficeVersion = "m365-current" | "word-2024" | "office-2021" | "office-2019" | "unknown";

export type HostDocumentState = {
  passwordProtected?: boolean;
  irmProtected?: boolean;
  macroEnabled?: boolean;
  embeddedOle?: boolean;
};

export type HostEnvironment = {
  platform: HostPlatform;
  officeVersion: OfficeVersion;
  wordApiVersion: string;
  document?: HostDocumentState;
};

export type HostFloorCode =
  | "SUPPORTED"
  | "UNSUPPORTED_HOST_API"
  | "UNSUPPORTED_PLATFORM"
  | "UNSUPPORTED_OFFICE_VERSION"
  | "PASSWORD_PROTECTED"
  | "IRM_PROTECTED"
  | "MACRO_ENABLED"
  | "EMBEDDED_OLE";

export type HostFloorAssessment = {
  supported: boolean;
  code: HostFloorCode;
  message: string;
};

const supportedPlatforms: readonly HostPlatform[] = ["windows-webview2", "mac", "web"];
const supportedOfficeVersions: readonly OfficeVersion[] = ["m365-current", "word-2024"];

function parseWordApiVersion(value: string): [number, number] | null {
  const match = /(\d+)\.(\d+)/.exec(value ?? "");
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

export function evaluateHostFloor(environment: HostEnvironment): HostFloorAssessment {
  const api = parseWordApiVersion(environment.wordApiVersion);
  if (!api || api[0] < 1 || (api[0] === 1 && api[1] < 6)) {
    return {
      supported: false,
      code: "UNSUPPORTED_HOST_API",
      message: "This Word Add-in requires WordApi 1.6 or later. Update Word or use a supported host.",
    };
  }
  if (!supportedPlatforms.includes(environment.platform)) {
    return {
      supported: false,
      code: "UNSUPPORTED_PLATFORM",
      message: environment.platform === "ipad" || environment.platform === "mobile"
        ? "Word on mobile and iPad is not supported. Open the matter on Word desktop (Windows WebView2, Mac) or Word on the web."
        : "This Word host is not supported. Use Word desktop on Windows WebView2 or Mac, Word 2024/M365 Current Channel, or Word on the web.",
    };
  }
  if (!supportedOfficeVersions.includes(environment.officeVersion)) {
    return {
      supported: false,
      code: "UNSUPPORTED_OFFICE_VERSION",
      message: "Perpetual Office 2019 and Office 2021 are not supported. Use Word 2024 or Microsoft 365 Current Channel.",
    };
  }
  const doc = environment.document ?? {};
  if (doc.passwordProtected) {
    return {
      supported: false,
      code: "PASSWORD_PROTECTED",
      message: "This document is password-protected. Remove document protection before opening the Word Add-in.",
    };
  }
  if (doc.irmProtected) {
    return {
      supported: false,
      code: "IRM_PROTECTED",
      message: "This document is protected by Information Rights Management (IRM). IRM documents cannot use the Word Add-in.",
    };
  }
  if (doc.macroEnabled) {
    return {
      supported: false,
      code: "MACRO_ENABLED",
      message: "Macro-enabled documents (.docm) are not supported. Use a macro-free word_review.docx working copy.",
    };
  }
  if (doc.embeddedOle) {
    return {
      supported: false,
      code: "EMBEDDED_OLE",
      message: "This document contains embedded OLE objects. Remove embedded OLE objects before using the Word Add-in.",
    };
  }
  return {
    supported: true,
    code: "SUPPORTED",
    message: "Supported Word host (WordApi 1.6).",
  };
}

// ---------------------------------------------------------------------------
// Manifest / CSP / AppSource policy validation
// ---------------------------------------------------------------------------

export function validateAddinManifest(xml: string): { valid: boolean; issues: string[] } {
  const issues: string[] = [];
  if (!/<OfficeApp\b[^>]*xsi:type="TaskPaneApp"/.test(xml)) issues.push("manifest must be an add-in-only TaskPaneApp");
  if (!/<Permissions>\s*ReadWriteDocument\s*<\/Permissions>/.test(xml)) issues.push("permissions must be ReadWriteDocument");
  if (!/<Hosts>\s*<Host\s+Name="Document"\s*\/>\s*<\/Hosts>/.test(xml)) issues.push("manifest must target Word Document host");
  if (!/<Set\s+Name="WordApi"\s+MinVersion="1\.6"\s*\/>/.test(xml)) issues.push("WordApi 1.6 requirement is missing");
  if (!/<Requirements>[\s\S]*<Sets\s+DefaultMinVersion="1\.6">/.test(xml)) issues.push("WordApi default minimum version must be 1.6");
  const source = /<SourceLocation\s+DefaultValue="([^"]+)"/.exec(xml)?.[1] ?? "";
  if (!source.startsWith("https://")) issues.push("taskpane SourceLocation must be HTTPS");
  if (!/<VersionOverrides\b/.test(xml)) issues.push("VersionOverrides ribbon command is required");
  if (!/<Id>[0-9a-fA-F-]{36}<\/Id>/.test(xml)) issues.push("manifest Id must be a GUID");
  if (/http:\/\//.test(xml.replace(/xmlns(:\w+)?="[^"]*"/g, ""))) issues.push("manifest must not use insecure http URLs");
  if (!/<SupportUrl\b/.test(xml) || !/<AppDomains>/.test(xml) || !/<IconUrl\b/.test(xml)) {
    issues.push("AppSource metadata (SupportUrl, AppDomains, IconUrl) is required");
  }
  return { valid: issues.length === 0, issues };
}

export function validateTaskpaneCsp(html: string): { valid: boolean; issues: string[] } {
  const issues: string[] = [];
  const csp = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(html)?.[1];
  if (!csp) {
    issues.push("strict Content-Security-Policy meta tag is required");
  } else {
    const directives = new Map(
      csp.split(";").map((part) => part.trim().split(/\s+/)).filter((parts) => parts[0]).map((parts) => [parts[0], parts.slice(1)]),
    );
    const scriptSrc = directives.get("script-src") ?? [];
    if (scriptSrc.length !== 2 || !scriptSrc.includes("'self'") || !scriptSrc.includes("https://appsforoffice.microsoft.com")) {
      issues.push("script-src must allow only 'self' and the Microsoft Office.js CDN");
    }
    if (!directives.has("default-src") || (directives.get("default-src") ?? []).join(" ") !== "'none'") {
      issues.push("default-src must be 'none'");
    }
    if ((directives.get("frame-src") ?? []).join(" ") !== "'none'") issues.push("frame-src must be 'none'");
    if (csp.includes("unsafe-inline") || csp.includes("unsafe-eval") || csp.includes("*")) {
      issues.push("CSP must not allow unsafe-inline, unsafe-eval, or wildcard origins");
    }
  }
  const externalScripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/gi)].map((match) => match[1]);
  const allowedScripts = [MICROSOFT_OFFICE_JS_CDN, "taskpane.js"];
  for (const src of externalScripts) {
    if (!allowedScripts.includes(src)) issues.push(`unexpected external script ${src}`);
  }
  if (!externalScripts.includes(MICROSOFT_OFFICE_JS_CDN)) issues.push("Office.js must load from the Microsoft CDN");
  if (!externalScripts.includes("taskpane.js")) issues.push("taskpane.js must be loaded");
  if (/<iframe\b/i.test(html)) issues.push("taskpane must never embed an iframe");
  if (/<form\b/i.test(html)) issues.push("taskpane must not include forms (form-action is none)");
  return { valid: issues.length === 0, issues };
}

export function validateTaskpaneScript(js: string): { valid: boolean; issues: string[] } {
  const issues: string[] = [];
  for (const forbidden of ["localStorage", "sessionStorage", "document.cookie", "Office.context.document.settings", "indexedDB", "createElement(\"iframe\")", "createElement('iframe')"]) {
    if (js.includes(forbidden)) issues.push(`taskpane must not access ${forbidden}`);
  }
  if (!js.includes("displayDialogAsync")) issues.push("taskpane must authenticate with Office displayDialogAsync");
  if (!js.includes("contentControls")) issues.push("taskpane must navigate Word content controls");
  if (!js.includes("addEventListener(\"online\"") && !js.includes("addEventListener('online'")) {
    issues.push("taskpane must handle online/offline status banners");
  }
  if (!js.includes("local-disk")) issues.push("taskpane must default downloads to local disk");
  if (!js.includes("M365") && !js.includes("OneDrive") && !js.includes("Copilot")) {
    issues.push("taskpane must display the M365/OneDrive/Copilot non-ZDR disclosure");
  }
  return { valid: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// Memory-only bearer tokens + WorkOS AuthKit OAuth 2.0 PKCE in displayDialogAsync
// ---------------------------------------------------------------------------

export type StoredTokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  tokenType: "Bearer";
};

export type MemoryTokenStore = {
  store(tokens: StoredTokens): void;
  getAccessToken(nowMs?: number): string | null;
  hasTokens(nowMs?: number): boolean;
  expiresAt(): number | null;
  clear(): void;
};

export function createMemoryTokenStore(clock: () => number = () => Date.now()): MemoryTokenStore {
  let tokens: StoredTokens | null = null;
  return {
    store(next: StoredTokens) {
      tokens = { ...next };
    },
    getAccessToken(nowMs = clock()) {
      if (!tokens || tokens.expiresAt <= nowMs) return null;
      return tokens.accessToken;
    },
    hasTokens(nowMs = clock()) {
      return tokens !== null && tokens.expiresAt > nowMs;
    },
    expiresAt() {
      return tokens ? tokens.expiresAt : null;
    },
    clear() {
      tokens = null;
    },
  };
}

export function createPkcePair(random: (size: number) => Buffer = randomBytes): {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
} {
  const codeVerifier = random(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "utf8").digest("base64url");
  return { codeVerifier, codeChallenge, codeChallengeMethod: "S256" };
}

export type AuthkitPkceConfig = {
  authEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  redirectUri: string;
  scope?: string;
};

export type WordDialogHost = {
  displayDialogAsync(url: string, options?: { height?: number; width?: number }): Promise<unknown>;
};

export type AuthDialogsResult =
  | { ok: true; expiresAt: number; tokenType: "Bearer"; memoryOnly: true }
  | { ok: false; code: string; message: string };

type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildAuthorizeUrl(
  config: AuthkitPkceConfig,
  state: string,
  codeChallenge: string,
): string {
  const url = new URL(config.authEndpoint);
  if (url.protocol !== "https:") throw new Error("auth_endpoint_must_be_https");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", config.scope ?? "openid profile email");
  return url.toString();
}

export async function authenticateWithPkceDialog(options: {
  host: WordDialogHost;
  config: AuthkitPkceConfig;
  fetchImpl: FetchLike;
  tokenStore: MemoryTokenStore;
  nowMs?: () => number;
  random?: (size: number) => Buffer;
}): Promise<AuthDialogsResult> {
  const nowMs = options.nowMs ?? (() => Date.now());
  const authUrlBase = new URL(options.config.authEndpoint);
  if (authUrlBase.protocol !== "https:") {
    return { ok: false, code: "AUTH_CONFIG_INVALID", message: "The AuthKit endpoint must use HTTPS." };
  }
  const tokenUrl = new URL(options.config.tokenEndpoint);
  if (tokenUrl.protocol !== "https:") {
    return { ok: false, code: "AUTH_CONFIG_INVALID", message: "The token endpoint must use HTTPS." };
  }
  if (!options.config.clientId || options.config.clientId.includes("secret")) {
    return { ok: false, code: "AUTH_CONFIG_INVALID", message: "A public WorkOS client id is required." };
  }
  const pkce = createPkcePair(options.random);
  const state = (options.random ?? randomBytes)(24).toString("base64url");
  const authUrl = buildAuthorizeUrl(options.config, state, pkce.codeChallenge);
  let message: unknown;
  try {
    // Office.js displayDialogAsync only: never an iframe.
    message = await options.host.displayDialogAsync(authUrl, { height: 62, width: 42 });
  } catch {
    return { ok: false, code: "AUTH_DIALOG_FAILED", message: "The sign-in dialog could not be completed." };
  }
  if (!isRecord(message)) {
    return { ok: false, code: "AUTH_DIALOG_FAILED", message: "The sign-in dialog returned no authorization response." };
  }
  const code = typeof message.code === "string" ? message.code : "";
  const returnedState = typeof message.state === "string" ? message.state : "";
  const origin = typeof message.origin === "string" ? message.origin : "";
  if (origin !== authUrlBase.origin) {
    return { ok: false, code: "AUTH_ORIGIN_MISMATCH", message: "The sign-in response origin did not match WorkOS AuthKit." };
  }
  if (!returnedState || returnedState !== state) {
    return { ok: false, code: "AUTH_STATE_MISMATCH", message: "The sign-in response state did not match this request." };
  }
  if (!code) {
    return { ok: false, code: "AUTH_CODE_MISSING", message: "The sign-in response did not include an authorization code." };
  }
  let tokenResponse: { ok: boolean; status: number; json(): Promise<unknown> };
  try {
    tokenResponse = await options.fetchImpl(options.config.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        code_verifier: pkce.codeVerifier,
        client_id: options.config.clientId,
        redirect_uri: options.config.redirectUri,
      }),
    });
  } catch {
    return { ok: false, code: "AUTH_TOKEN_EXCHANGE_FAILED", message: "The token exchange request failed." };
  }
  if (!tokenResponse.ok) {
    return { ok: false, code: "AUTH_TOKEN_EXCHANGE_FAILED", message: "The token exchange was rejected." };
  }
  let payload: unknown;
  try {
    payload = await tokenResponse.json();
  } catch {
    return { ok: false, code: "AUTH_TOKEN_EXCHANGE_FAILED", message: "The token exchange response was unreadable." };
  }
  if (!isRecord(payload)) {
    return { ok: false, code: "AUTH_TOKEN_EXCHANGE_FAILED", message: "The token exchange response was invalid." };
  }
  const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
  const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : NaN;
  const refreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token : undefined;
  const tokenType = payload.token_type === "Bearer" || payload.token_type === "bearer" ? "Bearer" : null;
  if (!accessToken || !tokenType || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return { ok: false, code: "AUTH_TOKEN_INVALID", message: "The token response was incomplete." };
  }
  if (expiresIn > 3600) {
    return { ok: false, code: "TOKEN_TTL_TOO_LONG", message: "Only short-lived bearer tokens (max 3600 seconds) are accepted." };
  }
  if (accessToken.includes("?") || authUrl.includes(accessToken)) {
    return { ok: false, code: "AUTH_TOKEN_LEAK", message: "Bearer tokens must never appear in URLs." };
  }
  const expiresAt = nowMs() + expiresIn * 1000;
  options.tokenStore.store({
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    expiresAt,
    tokenType: "Bearer",
  });
  // The token exists only in the closure-backed memory store; never document/storage/URL.
  return { ok: true, expiresAt, tokenType: "Bearer", memoryOnly: true };
}

// ---------------------------------------------------------------------------
// Retention disclosure + online-only banners
// ---------------------------------------------------------------------------

export const M365_NON_ZDR_DISCLOSURE =
  "Microsoft 365, OneDrive, and Copilot can retain or copy document content outside Patent Studio's zero data retention (non-ZDR) boundary. " +
  "The default is to download word_review.docx to local disk. Choosing OneDrive/M365 cloud storage requires explicit acknowledgement.";

export type RetentionDisclosure = {
  text: string;
  defaultDownloadTarget: "local-disk";
  localDiskDownloadDefault: true;
  remoteStorageRequiresAcknowledgement: true;
  remoteStorageAcknowledged: boolean;
  remoteStorageAllowed: boolean;
};

export function buildRetentionDisclosure(input: { remoteStorageAcknowledged?: boolean } = {}): RetentionDisclosure {
  const acknowledged = input.remoteStorageAcknowledged === true;
  return {
    text: M365_NON_ZDR_DISCLOSURE,
    defaultDownloadTarget: "local-disk",
    localDiskDownloadDefault: true,
    remoteStorageRequiresAcknowledgement: true,
    remoteStorageAcknowledged: acknowledged,
    remoteStorageAllowed: acknowledged,
  };
}

export function buildOnlineStatus(online: boolean): {
  online: boolean;
  syncAllowed: boolean;
  banner: string | null;
} {
  return {
    online,
    syncAllowed: online,
    banner: online ? null : "You are offline. The Word Add-in is online-only; save your local document and reconnect before syncing.",
  };
}

// ---------------------------------------------------------------------------
// Thin taskpane controller (host seam)
// ---------------------------------------------------------------------------

export type WordFinding = {
  findingId: string;
  anchorTag: string;
  ruleId: string;
  severity: string;
  message: string;
  status: string;
};

export type WordProvenance = {
  provenanceId: string;
  anchorTag: string;
  sourceRef: string;
  kgNodeId: string;
  quote: string;
  eligible: boolean;
};

export type WordTaskpaneHost = WordDialogHost & {
  environment: HostEnvironment;
  selectContentControl(anchorTag: string): Promise<{ tag: string; text: string } | null>;
  downloadLocalDisk(filename: string, bytes: Uint8Array): Promise<void>;
};

export type WordApiResponse = {
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
};

export type WordTaskpaneOptions = {
  config: AuthkitPkceConfig;
  fetchAuth: FetchLike;
  fetchApi: (path: string, init: { method?: string; headers: Record<string, string>; body?: string }) => Promise<WordApiResponse>;
  nowMs?: () => number;
  random?: (size: number) => Buffer;
  isOnline?: () => boolean;
};

export function createWordTaskpaneController(host: WordTaskpaneHost, options: WordTaskpaneOptions) {
  const nowMs = options.nowMs ?? (() => Date.now());
  const tokenStore = createMemoryTokenStore(nowMs);
  const state = {
    activated: false,
    refusal: null as HostFloorAssessment | null,
    authenticated: false,
    expiresAt: null as number | null,
    online: options.isOnline ? options.isOnline() : true,
    disclosure: buildRetentionDisclosure(),
    findings: [] as WordFinding[],
    provenance: [] as WordProvenance[],
    selected: null as { tag: string; text: string } | null,
    sessionId: null as string | null,
  };

  function onlineStatus() {
    return buildOnlineStatus(state.online);
  }

  return {
    state,
    tokenStore,
    onlineStatus,
    initialize() {
      const assessment = evaluateHostFloor(host.environment);
      if (!assessment.supported) {
        state.activated = false;
        state.refusal = assessment;
        return { status: "refused" as const, assessment, banner: onlineStatus().banner };
      }
      state.activated = true;
      state.refusal = null;
      return {
        status: "ready" as const,
        assessment,
        banner: onlineStatus().banner,
        disclosure: state.disclosure,
      };
    },
    async authenticate() {
      if (!state.activated) {
        return { ok: false as const, code: "HOST_REFUSED", message: "The current Word host is not supported." };
      }
      const result = await authenticateWithPkceDialog({
        host,
        config: options.config,
        fetchImpl: options.fetchAuth,
        tokenStore,
        nowMs,
        random: options.random,
      });
      state.authenticated = result.ok;
      state.expiresAt = result.ok ? result.expiresAt : null;
      return result;
    },
    setOnline(online: boolean) {
      state.online = online;
      return onlineStatus();
    },
    async apiGet(path: string): Promise<WordApiResponse> {
      const token = tokenStore.getAccessToken(nowMs());
      if (!token) {
        return { status: 401, ok: false, json: async () => ({ error: "NOT_AUTHENTICATED" }) };
      }
      if (!state.online) {
        return { status: 503, ok: false, json: async () => ({ error: "OFFLINE_ONLY" }) };
      }
      const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
      return options.fetchApi(path, { method: "GET", headers });
    },
    async loadSession(sessionId: string) {
      state.sessionId = sessionId;
      const [findingsResponse, provenanceResponse] = await Promise.all([
        this.apiGet(`/api/word-addin/sessions/${sessionId}/findings`),
        this.apiGet(`/api/word-addin/sessions/${sessionId}/provenance`),
      ]);
      if (!findingsResponse.ok || !provenanceResponse.ok) {
        return { ok: false as const, findingsStatus: findingsResponse.status, provenanceStatus: provenanceResponse.status };
      }
      state.findings = (await findingsResponse.json()) as WordFinding[];
      state.provenance = (await provenanceResponse.json()) as WordProvenance[];
      return { ok: true as const, findings: state.findings, provenance: state.provenance, banner: onlineStatus().banner };
    },
    async jumpToAnchor(anchorTag: string) {
      if (!state.activated) return { ok: false as const, code: "HOST_REFUSED" };
      const selected = await host.selectContentControl(anchorTag);
      state.selected = selected;
      return selected ? { ok: true as const, selected } : { ok: false as const, code: "ANCHOR_NOT_FOUND" };
    },
    async downloadWorkingCopyLocalDisk(filename: string, bytes: Uint8Array) {
      if (state.disclosure.defaultDownloadTarget !== "local-disk") {
        return { ok: false as const, code: "DISCLOSURE_REQUIRED" };
      }
      await host.downloadLocalDisk(filename, bytes);
      return { ok: true as const, target: "local-disk" as const, filename };
    },
    acknowledgeRemoteStorage(acknowledged: boolean) {
      state.disclosure = buildRetentionDisclosure({ remoteStorageAcknowledged: acknowledged });
      return state.disclosure;
    },
    snapshot() {
      return {
        activated: state.activated,
        refusal: state.refusal,
        authenticated: state.authenticated,
        expiresAt: state.expiresAt,
        online: state.online,
        banner: onlineStatus().banner,
        disclosure: state.disclosure,
        findings: state.findings,
        provenance: state.provenance,
        selected: state.selected,
        sessionId: state.sessionId,
        hasMemoryToken: tokenStore.hasTokens(nowMs()),
      };
    },
  };
}
