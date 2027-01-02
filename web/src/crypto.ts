import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import type { OrgRole, ReadIdentity, UserIdentity } from "./access";
import { isLocalDevAllowed } from "./api-guard";
import {
  isUuid,
  provisionContext,
  withTenantContext,
  type TenantContext,
  type TenantKind,
} from "./tenancy";

export const DEK_CACHE_MAX_TTL_MS = 5 * 60 * 1000;
export const DELETION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const DELETION_COMPLETION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const RAW_SEARCH_HIT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const CRITIQUE_PROSE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const METADATA_RETENTION_MS = 7 * 365 * 24 * 60 * 60 * 1000;

export const retentionWindows = {
  rawSearchHitMs: RAW_SEARCH_HIT_RETENTION_MS,
  critiqueProseMs: CRITIQUE_PROSE_RETENTION_MS,
  metadataMs: METADATA_RETENTION_MS,
} as const;

export type CryptoErrorCode =
  | "unauthenticated"
  | "forbidden"
  | "invalid_input"
  | "matter_not_found"
  | "record_not_found"
  | "blob_not_found"
  | "share_ext_missing"
  | "kms_error"
  | "decryption_failed"
  | "litigation_hold_active"
  | "not_authorized_for_hold"
  | "second_approver_required"
  | "hold_not_active"
  | "deletion_not_due"
  | "deletion_erased"
  | "rotation_requires_reason"
  | "invalid_aad";

export class CryptoError extends Error {
  constructor(public readonly code: CryptoErrorCode, message: string = code) {
    super(message);
    this.name = "CryptoError";
  }
}

export type KeyCustodyContext = {
  tenantId: string;
  matterId: string;
  keyVersion: number;
};

/** Thin outer key-custody port: KMS wrap/unwrap plus PITR-free external share store. */
export interface KeyCustodyPort {
  wrap(dek: Buffer, context: KeyCustodyContext): Promise<Buffer>;
  unwrap(wrapped: Buffer, context: KeyCustodyContext): Promise<Buffer>;
  putExternalShare(matterId: string, keyVersion: number, share: Buffer): Promise<void>;
  getExternalShare(matterId: string, keyVersion: number): Promise<Buffer | null>;
  deleteExternalShare(matterId: string, keyVersion: number): Promise<void>;
  deleteAllExternalShares(matterId: string): Promise<void>;
  emitEviction?(matterId: string, reason: "erasure" | "ethical_wall"): void;
  subscribeEviction?(listener: (matterId: string, reason: "erasure" | "ethical_wall") => void): () => void;
}

export interface BlobStoragePort {
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export interface WorkosPurgePort {
  purgeMatter(input: { tenantId: string; matterId: string; requestedAt: Date; erasedAt: Date }): Promise<boolean>;
}

const WRAP_MAGIC = Buffer.from("KMSW1");
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

function normalizeUuid(value: string): string {
  return value.trim().toLowerCase();
}

function aesKey(master: Buffer, context: { tenantId: string; matterId: string }): Buffer {
  return createHash("sha256")
    .update("patent-local-kms-v1")
    .update(master)
    .update(`${normalizeUuid(context.tenantId)}|${normalizeUuid(context.matterId)}`)
    .digest();
}

function wrapAad(context: KeyCustodyContext): Buffer {
  return Buffer.from(
    `wrap|${normalizeUuid(context.tenantId)}|${normalizeUuid(context.matterId)}|${context.keyVersion}`,
    "utf8",
  );
}

function kmsWrap(master: Buffer, dek: Buffer, context: KeyCustodyContext): Buffer {
  if (dek.length !== AES_KEY_BYTES) throw new CryptoError("invalid_input", "dek_must_be_32_bytes");
  const key = aesKey(master, context);
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(wrapAad(context));
  const ciphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0);
  return Buffer.concat([WRAP_MAGIC, iv, tag, ciphertext]);
}

function kmsUnwrap(master: Buffer, wrapped: Buffer, context: KeyCustodyContext): Buffer {
  if (wrapped.length < WRAP_MAGIC.length + GCM_IV_BYTES + GCM_TAG_BYTES + AES_KEY_BYTES ||
      !wrapped.subarray(0, WRAP_MAGIC.length).equals(WRAP_MAGIC)) {
    throw new CryptoError("kms_error", "invalid_wrapped_dek");
  }
  const ivStart = WRAP_MAGIC.length;
  const tagStart = ivStart + GCM_IV_BYTES;
  const bodyStart = tagStart + GCM_TAG_BYTES;
  const iv = wrapped.subarray(ivStart, tagStart);
  const tag = wrapped.subarray(tagStart, bodyStart);
  const ciphertext = wrapped.subarray(bodyStart);
  const key = aesKey(master, context);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(wrapAad(context));
    decipher.setAuthTag(tag);
    const dek = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (dek.length !== AES_KEY_BYTES) throw new Error("bad_dek_length");
    return dek;
  } catch {
    throw new CryptoError("kms_error", "kms_unwrap_failed");
  } finally {
    key.fill(0);
  }
}

export function localKeyCustodyAllowed(): boolean {
  return (
    isLocalDevAllowed() &&
    process.env.PATENT_ENV !== "production" &&
    !process.env.VERCEL &&
    !process.env.RENDER
  );
}

/**
 * Local in-memory fake AWS KMS + PITR-free DynamoDB port used by tests.
 * The external share map is the only store for share_ext and has no history,
 * backup, stream, or recovery surface.
 */
export class InMemoryKeyCustody implements KeyCustodyPort {
  private readonly master: Buffer;
  private readonly externalShares = new Map<string, Buffer>();
  private readonly listeners = new Set<(matterId: string, reason: "erasure" | "ethical_wall") => void>();
  public readonly pitrEnabled = false;
  public readonly backupsEnabled = false;
  public readonly streamsEnabled = false;
  public readonly kmsCalls: string[] = [];

  constructor(masterKey?: Buffer) {
    this.master = masterKey ? Buffer.from(masterKey) : randomBytes(32);
  }

  async wrap(dek: Buffer, context: KeyCustodyContext): Promise<Buffer> {
    if (dek.length !== AES_KEY_BYTES) throw new CryptoError("invalid_input", "dek_must_be_32_bytes");
    this.kmsCalls.push(`wrap:${context.matterId}:${context.keyVersion}`);
    return kmsWrap(this.master, dek, context);
  }

  async unwrap(wrapped: Buffer, context: KeyCustodyContext): Promise<Buffer> {
    this.kmsCalls.push(`unwrap:${context.matterId}:${context.keyVersion}`);
    return kmsUnwrap(this.master, wrapped, context);
  }

  private shareKey(matterId: string, keyVersion: number): string {
    return `${matterId}:${keyVersion}`;
  }

  async putExternalShare(matterId: string, keyVersion: number, share: Buffer): Promise<void> {
    this.externalShares.set(this.shareKey(matterId, keyVersion), Buffer.from(share));
  }

  async getExternalShare(matterId: string, keyVersion: number): Promise<Buffer | null> {
    const value = this.externalShares.get(this.shareKey(matterId, keyVersion));
    return value ? Buffer.from(value) : null;
  }

  async deleteExternalShare(matterId: string, keyVersion: number): Promise<void> {
    const key = this.shareKey(matterId, keyVersion);
    const share = this.externalShares.get(key);
    if (share) share.fill(0);
    this.externalShares.delete(key);
    this.emitEviction(matterId, "erasure");
  }

  async deleteAllExternalShares(matterId: string): Promise<void> {
    for (const key of [...this.externalShares.keys()]) {
      if (key.startsWith(`${matterId}:`)) {
        const share = this.externalShares.get(key);
        if (share) share.fill(0);
        this.externalShares.delete(key);
      }
    }
    this.emitEviction(matterId, "erasure");
  }

  shareCount(): number {
    return this.externalShares.size;
  }

  emitEviction(matterId: string, reason: "erasure" | "ethical_wall"): void {
    for (const listener of this.listeners) listener(matterId, reason);
  }

  subscribeEviction(listener: (matterId: string, reason: "erasure" | "ethical_wall") => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/**
 * Local filesystem external share custody for development/E2E across web + worker
 * processes. Strictly disallowed outside localKeyCustodyAllowed().
 */
export class FileSystemKeyCustody implements KeyCustodyPort {
  private readonly dir: string;
  private readonly master: Buffer;
  private readonly listeners = new Set<(matterId: string, reason: "erasure" | "ethical_wall") => void>();

  constructor(options: { dir: string; masterKey: Buffer }) {
    if (!options.dir || !options.dir.trim()) throw new CryptoError("kms_error", "custody_dir_required");
    if (options.masterKey.length !== AES_KEY_BYTES) {
      throw new CryptoError("kms_error", "local_kms_master_key_invalid");
    }
    this.dir = path.resolve(options.dir);
    this.master = Buffer.from(options.masterKey);
  }

  private sharePath(matterId: string, keyVersion: number): string {
    if (!isUuid(matterId) || !Number.isInteger(keyVersion) || keyVersion < 1) {
      throw new CryptoError("invalid_input", "invalid_share_key");
    }
    const target = path.resolve(this.dir, `${normalizeUuid(matterId)}.v${keyVersion}.share`);
    if (path.dirname(target) !== this.dir) {
      throw new CryptoError("invalid_input", "invalid_share_path");
    }
    return target;
  }

  private zeroAndUnlink(filePath: string): void {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > 0) {
        fs.writeFileSync(filePath, Buffer.alloc(stat.size), { mode: 0o600 });
      }
      fs.unlinkSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }

  async wrap(dek: Buffer, context: KeyCustodyContext): Promise<Buffer> {
    return kmsWrap(this.master, dek, context);
  }

  async unwrap(wrapped: Buffer, context: KeyCustodyContext): Promise<Buffer> {
    return kmsUnwrap(this.master, wrapped, context);
  }

  async putExternalShare(matterId: string, keyVersion: number, share: Buffer): Promise<void> {
    const filePath = this.sharePath(matterId, keyVersion);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, share, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  async getExternalShare(matterId: string, keyVersion: number): Promise<Buffer | null> {
    const filePath = this.sharePath(matterId, keyVersion);
    try {
      return Buffer.from(fs.readFileSync(filePath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw error;
    }
  }

  async deleteExternalShare(matterId: string, keyVersion: number): Promise<void> {
    this.zeroAndUnlink(this.sharePath(matterId, keyVersion));
    this.emitEviction(matterId, "erasure");
  }

  async deleteAllExternalShares(matterId: string): Promise<void> {
    if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
    const prefix = `${normalizeUuid(matterId)}.v`;
    try {
      for (const entry of fs.readdirSync(this.dir)) {
        if (entry.startsWith(prefix) && entry.endsWith(".share")) {
          const full = path.resolve(this.dir, entry);
          if (path.dirname(full) === this.dir) this.zeroAndUnlink(full);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    this.emitEviction(matterId, "erasure");
  }

  emitEviction(matterId: string, reason: "erasure" | "ethical_wall"): void {
    for (const listener of this.listeners) listener(matterId, reason);
  }

  subscribeEviction(listener: (matterId: string, reason: "erasure" | "ethical_wall") => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/**
 * Fail-closed HTTP external key-custody adapter (wraps/unwraps DEKs and manages
 * PITR-free external share_ext storage outside PostgreSQL).
 */
export class HttpExternalKeyCustody implements KeyCustodyPort {
  private readonly baseUrl: string;
  private readonly authToken: string | null;
  private readonly listeners = new Set<(matterId: string, reason: "erasure" | "ethical_wall") => void>();

  constructor(options: { endpoint: string; authToken?: string | null }) {
    let parsed: URL;
    try {
      parsed = new URL(options.endpoint.trim());
    } catch {
      throw new CryptoError("kms_error", "external_key_custody_endpoint_invalid");
    }
    if (parsed.username || parsed.password) {
      throw new CryptoError("kms_error", "external_key_custody_credentials_in_url");
    }
    const isLocalHttp =
      parsed.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname.toLowerCase()) &&
      localKeyCustodyAllowed();
    if (parsed.protocol !== "https:" && !isLocalHttp) {
      throw new CryptoError("kms_error", "external_key_custody_https_required");
    }
    this.baseUrl = parsed.toString().replace(/\/+$/, "");
    this.authToken = options.authToken?.trim() || null;
  }

  private headers(): Record<string, string> {
    const out: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (this.authToken) out.authorization = `Bearer ${this.authToken}`;
    return out;
  }

  private async request(method: string, route: string, body?: Record<string, unknown>): Promise<Response> {
    try {
      return await fetch(`${this.baseUrl}${route}`, {
        method,
        headers: this.headers(),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new CryptoError("kms_error", "external_key_custody_unreachable");
    }
  }

  async wrap(dek: Buffer, context: KeyCustodyContext): Promise<Buffer> {
    if (dek.length !== AES_KEY_BYTES) throw new CryptoError("invalid_input", "dek_must_be_32_bytes");
    const res = await this.request("POST", "/wrap", {
      tenantId: normalizeUuid(context.tenantId),
      matterId: normalizeUuid(context.matterId),
      keyVersion: context.keyVersion,
      dek: dek.toString("base64"),
    });
    if (!res.ok) throw new CryptoError("kms_error", "external_kms_wrap_failed");
    const json = (await res.json().catch(() => null)) as { wrapped?: unknown } | null;
    if (!json || typeof json.wrapped !== "string") throw new CryptoError("kms_error", "external_kms_wrap_invalid");
    return Buffer.from(json.wrapped, "base64");
  }

  async unwrap(wrapped: Buffer, context: KeyCustodyContext): Promise<Buffer> {
    const res = await this.request("POST", "/unwrap", {
      tenantId: normalizeUuid(context.tenantId),
      matterId: normalizeUuid(context.matterId),
      keyVersion: context.keyVersion,
      wrapped: wrapped.toString("base64"),
    });
    if (!res.ok) throw new CryptoError("kms_error", "external_kms_unwrap_failed");
    const json = (await res.json().catch(() => null)) as { dek?: unknown } | null;
    if (!json || typeof json.dek !== "string") throw new CryptoError("kms_error", "external_kms_unwrap_invalid");
    const dek = Buffer.from(json.dek, "base64");
    if (dek.length !== AES_KEY_BYTES) throw new CryptoError("kms_error", "external_kms_unwrap_invalid");
    return dek;
  }

  async putExternalShare(matterId: string, keyVersion: number, share: Buffer): Promise<void> {
    if (!isUuid(matterId) || !Number.isInteger(keyVersion) || keyVersion < 1) {
      throw new CryptoError("invalid_input", "invalid_share_key");
    }
    const res = await this.request("PUT", `/shares/${normalizeUuid(matterId)}/${keyVersion}`, {
      share: share.toString("base64"),
    });
    if (!res.ok) throw new CryptoError("kms_error", "external_share_put_failed");
  }

  async getExternalShare(matterId: string, keyVersion: number): Promise<Buffer | null> {
    if (!isUuid(matterId) || !Number.isInteger(keyVersion) || keyVersion < 1) {
      throw new CryptoError("invalid_input", "invalid_share_key");
    }
    const res = await this.request("GET", `/shares/${normalizeUuid(matterId)}/${keyVersion}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new CryptoError("kms_error", "external_share_get_failed");
    const json = (await res.json().catch(() => null)) as { share?: unknown } | null;
    if (!json || typeof json.share !== "string") throw new CryptoError("share_ext_missing", "external_share_missing");
    return Buffer.from(json.share, "base64");
  }

  async deleteExternalShare(matterId: string, keyVersion: number): Promise<void> {
    if (!isUuid(matterId) || !Number.isInteger(keyVersion) || keyVersion < 1) {
      throw new CryptoError("invalid_input", "invalid_share_key");
    }
    const res = await this.request("DELETE", `/shares/${normalizeUuid(matterId)}/${keyVersion}`);
    if (!res.ok && res.status !== 404) throw new CryptoError("kms_error", "external_share_delete_failed");
    this.emitEviction(matterId, "erasure");
  }

  async deleteAllExternalShares(matterId: string): Promise<void> {
    if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
    const res = await this.request("DELETE", `/shares/${normalizeUuid(matterId)}`);
    if (!res.ok && res.status !== 404) throw new CryptoError("kms_error", "external_share_delete_failed");
    this.emitEviction(matterId, "erasure");
  }

  emitEviction(matterId: string, reason: "erasure" | "ethical_wall"): void {
    for (const listener of this.listeners) listener(matterId, reason);
  }

  subscribeEviction(listener: (matterId: string, reason: "erasure" | "ethical_wall") => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

let cachedDefaultKeyCustody: { key: string; custody: KeyCustodyPort } | null = null;

function resolveLocalMasterKey(): Buffer {
  const configured = process.env.PATENT_LOCAL_KMS_MASTER_KEY_HEX?.trim();
  if (configured) {
    if (!/^[0-9a-f]{64}$/i.test(configured)) {
      throw new CryptoError("kms_error", "local_kms_master_key_invalid");
    }
    return Buffer.from(configured, "hex");
  }
  const seed = process.env.PATENT_LOCAL_DEV_SEED?.trim() || "patent-studio-local-kms-master-v1";
  return createHash("sha256").update(`patent-local-kms-master-v1|${seed}`, "utf8").digest();
}

export function getDefaultKeyCustody(): KeyCustodyPort {
  const endpoint = process.env.PATENT_KEY_CUSTODY_ENDPOINT?.trim();
  if (endpoint) {
    const authToken = process.env.PATENT_KEY_CUSTODY_AUTH_TOKEN?.trim() || "";
    const cacheKey = `http|${endpoint}|${authToken}`;
    if (cachedDefaultKeyCustody?.key === cacheKey) return cachedDefaultKeyCustody.custody;
    const custody = new HttpExternalKeyCustody({ endpoint, authToken });
    cachedDefaultKeyCustody = { key: cacheKey, custody };
    return custody;
  }
  if (localKeyCustodyAllowed()) {
    const dir = path.resolve(
      /*turbopackIgnore: true*/ (process.env.PATENT_LOCAL_KEY_CUSTODY_DIR?.trim() || path.join(os.tmpdir(), "patent-studio-key-custody")),
    );
    const masterKey = resolveLocalMasterKey();
    const cacheKey = `fs|${dir}|${masterKey.toString("hex")}`;
    if (cachedDefaultKeyCustody?.key === cacheKey) {
      masterKey.fill(0);
      return cachedDefaultKeyCustody.custody;
    }
    const custody = new FileSystemKeyCustody({ dir, masterKey });
    masterKey.fill(0);
    cachedDefaultKeyCustody = { key: cacheKey, custody };
    return custody;
  }
  throw new CryptoError("kms_error", "external_key_custody_required");
}

export async function loadDekOnClient(
  client: PoolClient,
  input: {
    tenantId: string;
    matterId: string;
    keyVersion?: number;
    keyCustody?: KeyCustodyPort;
    cache?: DekCache;
  },
): Promise<{ dek: Buffer; keyVersion: number }> {
  const custody = input.keyCustody ?? getDefaultKeyCustody();
  let version = input.keyVersion;
  if (!version) {
    const activeRes = await client.query<{ key_version: number }>(
      "SELECT key_version FROM patent.matter_dek_shares WHERE tenant_id = $1 AND matter_id = $2 AND status = 'active' ORDER BY key_version DESC LIMIT 1",
      [input.tenantId, input.matterId],
    );
    version = activeRes.rows[0]?.key_version;
  }
  if (!version) throw new CryptoError("share_ext_missing", "matter_key_missing");
  const cached = input.cache?.get(input.matterId, version);
  if (cached) return { dek: cached, keyVersion: version };
  const shareRes = await client.query<ShareRow>(
    `SELECT key_version, share_neon, status FROM patent.matter_dek_shares
      WHERE tenant_id = $1 AND matter_id = $2 AND key_version = $3`,
    [input.tenantId, input.matterId, version],
  );
  const share = shareRes.rows[0];
  if (!share || share.status === "erased") throw new CryptoError("share_ext_missing", "key_share_erased");
  const external = await custody.getExternalShare(input.matterId, version);
  if (!external) throw new CryptoError("share_ext_missing", "external_share_missing");
  const wrapped = xorShares(Buffer.from(share.share_neon), external);
  let dek: Buffer;
  try {
    dek = await custody.unwrap(wrapped, { tenantId: input.tenantId, matterId: input.matterId, keyVersion: version });
  } catch (error) {
    if (error instanceof CryptoError) throw error;
    throw new CryptoError("kms_error");
  }
  input.cache?.set(input.matterId, version, dek);
  return { dek, keyVersion: version };
}

export async function ensureMatterKeyOnClient(
  client: PoolClient,
  input: {
    tenantId: string;
    matterId: string;
    at: Date;
    keyCustody?: KeyCustodyPort;
    cache?: DekCache;
  },
): Promise<{ keyVersion: number; dek: Buffer }> {
  const custody = input.keyCustody ?? getDefaultKeyCustody();
  const activeRes = await client.query<{ key_version: number }>(
    "SELECT key_version FROM patent.matter_dek_shares WHERE tenant_id = $1 AND matter_id = $2 AND status = 'active' ORDER BY key_version DESC LIMIT 1",
    [input.tenantId, input.matterId],
  );
  const existing = activeRes.rows[0]?.key_version;
  if (existing) {
    return loadDekOnClient(client, {
      tenantId: input.tenantId,
      matterId: input.matterId,
      keyVersion: existing,
      keyCustody: custody,
      cache: input.cache,
    });
  }
  const versionRes = await client.query<{ next: number }>(
    "SELECT COALESCE(MAX(key_version), 0) + 1 AS next FROM patent.matter_dek_shares WHERE tenant_id = $1 AND matter_id = $2",
    [input.tenantId, input.matterId],
  );
  const keyVersion = versionRes.rows[0]?.next ?? 1;
  const dek = randomBytes(AES_KEY_BYTES);
  const wrapped = await custody.wrap(dek, { tenantId: input.tenantId, matterId: input.matterId, keyVersion });
  const mask = randomBytes(wrapped.length);
  const shareExt = xorShares(wrapped, mask);
  await custody.putExternalShare(input.matterId, keyVersion, shareExt);
  await client.query(
    `INSERT INTO patent.matter_dek_shares
       (tenant_id, matter_id, key_version, share_neon, status, created_at)
     VALUES ($1, $2, $3, $4, 'active', $5)`,
    [input.tenantId, input.matterId, keyVersion, mask, input.at.toISOString()],
  );
  input.cache?.set(input.matterId, keyVersion, dek);
  return { keyVersion, dek };
}

export class InMemoryBlobStorage implements BlobStoragePort {
  private readonly objects = new Map<string, Buffer>();
  public readonly deletedKeys: string[] = [];

  async put(key: string, bytes: Buffer): Promise<void> {
    this.objects.set(key, Buffer.from(bytes));
  }

  async get(key: string): Promise<Buffer | null> {
    const value = this.objects.get(key);
    return value ? Buffer.from(value) : null;
  }

  async delete(key: string): Promise<void> {
    const value = this.objects.get(key);
    if (value) value.fill(0);
    this.objects.delete(key);
    this.deletedKeys.push(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  has(key: string): boolean {
    return this.objects.has(key);
  }
}

export class RecordingWorkosPurgePort implements WorkosPurgePort {
  public readonly purged: Array<{ tenantId: string; matterId: string; requestedAt: Date; erasedAt: Date }> = [];

  async purgeMatter(input: { tenantId: string; matterId: string; requestedAt: Date; erasedAt: Date }): Promise<boolean> {
    this.purged.push({ ...input });
    return true;
  }
}

/** AES-256-GCM helpers with explicit AAD. Auth tag is returned separately. */
export function aesGcmEncrypt(dek: Buffer, plaintext: Buffer, aad: string, iv?: Buffer) {
  if (dek.length !== AES_KEY_BYTES) throw new CryptoError("invalid_input", "dek_must_be_32_bytes");
  const nonce = iv ? Buffer.from(iv) : randomBytes(GCM_IV_BYTES);
  if (nonce.length !== GCM_IV_BYTES) throw new CryptoError("invalid_input", "iv_must_be_12_bytes");
  const cipher = createCipheriv("aes-256-gcm", dek, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { nonce, ciphertext, authTag };
}

export function aesGcmDecrypt(dek: Buffer, nonce: Buffer, ciphertext: Buffer, authTag: Buffer, aad: string): Buffer {
  if (dek.length !== AES_KEY_BYTES) throw new CryptoError("invalid_input", "dek_must_be_32_bytes");
  if (nonce.length !== GCM_IV_BYTES || authTag.length !== GCM_TAG_BYTES) {
    throw new CryptoError("decryption_failed", "invalid_envelope");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", dek, nonce);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new CryptoError("decryption_failed", "authentication_failed");
  }
}

export function buildRecordAad(tenantId: string, matterId: string, recordId: string): string {
  if (!tenantId || !matterId || !recordId) throw new CryptoError("invalid_aad");
  return `${tenantId}|${matterId}|${recordId}`;
}

export function buildColumnAad(matterId: string, columnId: string): string {
  if (!matterId || !columnId) throw new CryptoError("invalid_aad");
  return `${matterId}||${columnId}`;
}

export function xorShares(left: Buffer, right: Buffer): Buffer {
  if (left.length !== right.length) throw new CryptoError("decryption_failed", "share_length_mismatch");
  const out = Buffer.alloc(left.length);
  for (let i = 0; i < left.length; i += 1) out[i] = left[i] ^ right[i];
  return out;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type CachedDek = { key: Buffer; version: number; expiresAt: number };

export class DekCache {
  private readonly entries = new Map<string, CachedDek>();
  public readonly stats = { hits: 0, misses: 0, evictions: 0, zeroizations: 0 };
  private readonly maxTtlMs: number;

  constructor(
    private readonly now: () => Date,
    options: { maxTtlMs?: number; onZeroize?: (matterId: string, version: number, key: Buffer) => void } = {},
  ) {
    this.maxTtlMs = Math.min(options.maxTtlMs ?? DEK_CACHE_MAX_TTL_MS, DEK_CACHE_MAX_TTL_MS);
    this.onZeroize = options.onZeroize;
  }

  private readonly onZeroize?: (matterId: string, version: number, key: Buffer) => void;

  private cacheKey(matterId: string, version: number): string {
    return `${matterId}:${version}`;
  }

  get(matterId: string, version: number): Buffer | null {
    const key = this.cacheKey(matterId, version);
    const entry = this.entries.get(key);
    if (!entry) {
      this.stats.misses += 1;
      return null;
    }
    if (entry.expiresAt <= this.now().getTime()) {
      this.evictEntry(key, matterId, entry);
      this.stats.misses += 1;
      return null;
    }
    this.stats.hits += 1;
    return Buffer.from(entry.key);
  }

  set(matterId: string, version: number, dek: Buffer, ttlMs = this.maxTtlMs): void {
    const key = this.cacheKey(matterId, version);
    const existing = this.entries.get(key);
    if (existing) this.evictEntry(key, matterId, existing);
    const boundedTtl = Math.max(1, Math.min(ttlMs, this.maxTtlMs));
    this.entries.set(key, {
      key: Buffer.from(dek),
      version,
      expiresAt: this.now().getTime() + boundedTtl,
    });
  }

  evict(matterId: string): void {
    for (const [cacheKey, entry] of [...this.entries]) {
      if (cacheKey.startsWith(`${matterId}:`)) this.evictEntry(cacheKey, matterId, entry);
    }
  }

  evictAll(): void {
    for (const [cacheKey, entry] of [...this.entries]) {
      const matterId = cacheKey.split(":")[0];
      this.evictEntry(cacheKey, matterId, entry);
    }
  }

  private evictEntry(cacheKey: string, matterId: string, entry: CachedDek): void {
    this.entries.delete(cacheKey);
    entry.key.fill(0);
    this.stats.evictions += 1;
    this.stats.zeroizations += 1;
    this.onZeroize?.(matterId, entry.version, entry.key);
  }

  has(matterId: string, version?: number): boolean {
    if (version !== undefined) return this.entries.has(this.cacheKey(matterId, version));
    return [...this.entries.keys()].some((key) => key.startsWith(`${matterId}:`));
  }

  size(): number {
    return this.entries.size;
  }
}

export type CryptoOptions = {
  now?: () => Date;
  keyCustody?: KeyCustodyPort;
  storage?: BlobStoragePort;
  workos?: WorkosPurgePort;
  cacheTtlMs?: number;
  cache?: DekCache;
};

type Actor = { tenantId: string; tenantKind: TenantKind; userId: string; orgRole: OrgRole; personalOwnerUserId: string | null };

type ShareRow = {
  key_version: number;
  share_neon: Buffer;
  status: "active" | "rotated" | "erased";
};

type RecordRow = {
  record_id: string;
  tenant_id: string;
  matter_id: string;
  record_kind: string;
  column_id: string | null;
  key_version: number;
  nonce: Buffer;
  ciphertext: Buffer;
  auth_tag: Buffer;
  aad: string;
  metadata: Record<string, unknown>;
  created_at: Date;
  expires_at: Date | null;
  purged_at: Date | null;
};

type BlobRow = {
  blob_id: string;
  tenant_id: string;
  matter_id: string;
  blob_key: string;
  key_version: number;
  content_sha256: string;
  metadata: Record<string, unknown>;
  created_at: Date;
  expires_at: Date | null;
  deleted_at: Date | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function requireVerifiedUser(identity: UserIdentity | null): UserIdentity & { id: string } {
  if (!identity) throw new CryptoError("unauthenticated");
  if (identity.emailVerified !== true || typeof identity.id !== "string" || identity.id.trim().length === 0) {
    throw new CryptoError("forbidden");
  }
  return identity as UserIdentity & { id: string };
}

function normalizeBlobKey(blobKey: string): string {
  const trimmed = blobKey.trim();
  if (!trimmed || trimmed.length > 400) throw new CryptoError("invalid_input", "invalid_blob_key");
  return trimmed;
}

function storageKey(tenantId: string, matterId: string, blobKey: string): string {
  return `${tenantId}/${matterId}/${blobKey}`;
}

function blobEnvelope(nonce: Buffer, authTag: Buffer, ciphertext: Buffer): Buffer {
  return Buffer.concat([nonce, authTag, ciphertext]);
}

function parseBlobEnvelope(envelope: Buffer): { nonce: Buffer; authTag: Buffer; ciphertext: Buffer } {
  if (envelope.length < GCM_IV_BYTES + GCM_TAG_BYTES) throw new CryptoError("decryption_failed", "invalid_blob_envelope");
  return {
    nonce: envelope.subarray(0, GCM_IV_BYTES),
    authTag: envelope.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES),
    ciphertext: envelope.subarray(GCM_IV_BYTES + GCM_TAG_BYTES),
  };
}

export function makeCryptoOperations(pool: Pool, readIdentity: ReadIdentity, options: CryptoOptions = {}) {
  const now = options.now ?? (() => new Date());
  let resolvedKeyCustody: KeyCustodyPort | undefined = options.keyCustody;
  const storage = options.storage ?? new InMemoryBlobStorage();
  const workos = options.workos ?? new RecordingWorkosPurgePort();
  const cache = options.cache ?? new DekCache(now, { maxTtlMs: options.cacheTtlMs });

  let unsubscribe: (() => void) | undefined = resolvedKeyCustody?.subscribeEviction?.((matterId) => cache.evict(matterId));

  function resolveKeyCustody(): KeyCustodyPort {
    if (!resolvedKeyCustody) {
      resolvedKeyCustody = getDefaultKeyCustody();
      unsubscribe = resolvedKeyCustody.subscribeEviction?.((matterId) => cache.evict(matterId));
    }
    return resolvedKeyCustody;
  }

  async function actor(): Promise<Actor> {
    const identity = requireVerifiedUser(await readIdentity().catch(() => null));
    const context: TenantContext = await provisionContext(pool, identity, now());
    return {
      tenantId: context.tenantId,
      tenantKind: context.tenantKind,
      userId: context.userId,
      orgRole: context.orgRole,
      personalOwnerUserId: context.personalOwnerUserId,
    };
  }

  async function runAs<T>(current: Actor, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return withTenantContext(pool, { tenantId: current.tenantId, userId: current.userId, now: now() }, fn);
  }

  async function recordAudit(
    client: PoolClient,
    event: {
      tenantId: string;
      matterId?: string | null;
      actorUserId: string;
      eventType: string;
      subjectId?: string | null;
      reason?: string | null;
      details?: Record<string, unknown>;
      createdAt: Date;
    },
  ): Promise<void> {
    await client.query(
      `SELECT patent.record_matter_audit($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [
        event.tenantId, event.matterId ?? null, event.actorUserId, event.eventType,
        event.subjectId ?? null, event.reason ?? null, JSON.stringify(event.details ?? {}),
        event.createdAt.toISOString(),
      ],
    );
  }

  async function assertMatterVisible(client: PoolClient, matterId: string): Promise<void> {
    const res = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
    if (!res.rows[0]) throw new CryptoError("matter_not_found");
  }

  async function assertMatterInTenant(client: PoolClient, current: Actor, matterId: string): Promise<void> {
    const res = await client.query<{ ok: boolean }>(
      "SELECT patent.matter_belongs_to_tenant($1, $2) AS ok",
      [current.tenantId, matterId],
    );
    if (!res.rows[0]?.ok) throw new CryptoError("matter_not_found");
  }

  async function hasActiveHold(client: PoolClient, matterId: string): Promise<boolean> {
    const res = await client.query(
      "SELECT 1 FROM patent.litigation_holds WHERE matter_id = $1 AND status = 'active' LIMIT 1",
      [matterId],
    );
    return Boolean(res.rows[0]);
  }

  async function activeKeyVersion(client: PoolClient, matterId: string): Promise<number | null> {
    const res = await client.query<{ key_version: number }>(
      "SELECT key_version FROM patent.matter_dek_shares WHERE matter_id = $1 AND status = 'active' ORDER BY key_version DESC LIMIT 1",
      [matterId],
    );
    return res.rows[0]?.key_version ?? null;
  }

  async function loadDek(
    client: PoolClient,
    current: Actor,
    matterId: string,
    keyVersion?: number,
  ): Promise<{ dek: Buffer; keyVersion: number }> {
    return loadDekOnClient(client, {
      tenantId: current.tenantId,
      matterId,
      keyVersion,
      keyCustody: resolveKeyCustody(),
      cache,
    });
  }

  async function createNewKey(
    client: PoolClient,
    current: Actor,
    matterId: string,
    at: Date,
  ): Promise<{ keyVersion: number; dek: Buffer }> {
    const custody = resolveKeyCustody();
    const versionRes = await client.query<{ next: number }>(
      "SELECT COALESCE(MAX(key_version), 0) + 1 AS next FROM patent.matter_dek_shares WHERE tenant_id = $1 AND matter_id = $2",
      [current.tenantId, matterId],
    );
    const keyVersion = versionRes.rows[0]?.next ?? 1;
    const dek = randomBytes(AES_KEY_BYTES);
    const wrapped = await custody.wrap(dek, { tenantId: current.tenantId, matterId, keyVersion });
    const mask = randomBytes(wrapped.length);
    const shareExt = xorShares(wrapped, mask);
    await custody.putExternalShare(matterId, keyVersion, shareExt);
    await client.query(
      `INSERT INTO patent.matter_dek_shares
         (tenant_id, matter_id, key_version, share_neon, status, created_at)
       VALUES ($1, $2, $3, $4, 'active', $5)`,
      [current.tenantId, matterId, keyVersion, mask, at.toISOString()],
    );
    cache.set(matterId, keyVersion, dek);
    return { keyVersion, dek };
  }

  async function getOrCreateKey(
    client: PoolClient,
    current: Actor,
    matterId: string,
    at: Date,
  ): Promise<{ keyVersion: number }> {
    const existing = await activeKeyVersion(client, matterId);
    if (existing) return { keyVersion: existing };
    await createNewKey(client, current, matterId, at);
    return { keyVersion: await activeKeyVersion(client, matterId) ?? 1 };
  }

  async function insertEncryptedRecord(
    client: PoolClient,
    current: Actor,
    matterId: string,
    input: {
      recordKind: string;
      columnId?: string | null;
      recordId?: string | null;
      plaintext: Buffer;
      keyVersion: number;
      metadata?: Record<string, unknown>;
      expiresAt?: Date | null;
      at: Date;
    },
  ) {
    const columnMode = input.columnId !== null && input.columnId !== undefined;
    const recordId = columnMode ? randomUUID() : (input.recordId ?? randomUUID());
    if (!isUuid(recordId)) throw new CryptoError("invalid_input", "invalid_record_id");
    const aad = columnMode
      ? buildColumnAad(matterId, input.columnId!)
      : buildRecordAad(current.tenantId, matterId, recordId);
    const { dek } = await loadDek(client, current, matterId, input.keyVersion);
    const { nonce, ciphertext, authTag } = aesGcmEncrypt(dek, input.plaintext, aad);
    if (columnMode) {
      const existing = await client.query<{ record_id: string }>(
        `SELECT record_id FROM patent.matter_encrypted_records
          WHERE tenant_id = $1 AND matter_id = $2 AND record_kind = $3 AND column_id = $4`,
        [current.tenantId, matterId, input.recordKind, input.columnId],
      );
      if (existing.rows[0]) {
        await client.query(
          `UPDATE patent.matter_encrypted_records
              SET key_version = $1, nonce = $2, ciphertext = $3, auth_tag = $4, aad = $5,
                  byte_size = $6, metadata = $7, created_at = $8, expires_at = $9, purged_at = NULL
            WHERE record_id = $10`,
          [
            input.keyVersion, nonce, ciphertext, authTag, aad, input.plaintext.length,
            JSON.stringify(input.metadata ?? {}), input.at.toISOString(),
            input.expiresAt ? input.expiresAt.toISOString() : null, existing.rows[0].record_id,
          ],
        );
        return { recordId: existing.rows[0].record_id, keyVersion: input.keyVersion, aad };
      }
    }
    await client.query(
      `INSERT INTO patent.matter_encrypted_records
         (record_id, tenant_id, matter_id, record_kind, column_id, key_version, nonce, ciphertext,
          auth_tag, aad, byte_size, metadata, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        recordId, current.tenantId, matterId, input.recordKind, input.columnId ?? null,
        input.keyVersion, nonce, ciphertext, authTag, aad, input.plaintext.length,
        JSON.stringify(input.metadata ?? {}), input.at.toISOString(),
        input.expiresAt ? input.expiresAt.toISOString() : null,
      ],
    );
    return { recordId, keyVersion: input.keyVersion, aad };
  }

  function rowExpiresAt(kind: string, createdAt: Date): Date | null {
    if (kind === "raw_search_hit") return new Date(createdAt.getTime() + RAW_SEARCH_HIT_RETENTION_MS);
    if (kind === "critique_prose" || kind === "fto_prose") {
      return new Date(createdAt.getTime() + CRITIQUE_PROSE_RETENTION_MS);
    }
    return null;
  }

  const operations = {
    cache,
    get keyCustody(): KeyCustodyPort {
      return resolveKeyCustody();
    },
    storage,
    workos,

    dispose(): void {
      unsubscribe?.();
      cache.evictAll();
    },

    notifyEthicalWallChange(matterId: string): void {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      cache.evict(matterId);
      resolvedKeyCustody?.emitEviction?.(matterId, "ethical_wall");
    },

    async ensureMatterKey(matterId: string): Promise<{ matterId: string; keyVersion: number }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterVisible(client, matterId);
        const { keyVersion } = await getOrCreateKey(client, current, matterId, now());
        return { matterId, keyVersion };
      });
    },

    async encryptRecord(input: {
      matterId: string;
      recordKind: string;
      plaintext: Buffer | string;
      recordId?: string;
      columnId?: string;
      metadata?: Record<string, unknown>;
      expiresAt?: Date | string | null;
      applyRetention?: boolean;
    }): Promise<{ recordId: string; matterId: string; keyVersion: number; aad: string; expiresAt: string | null }> {
      if (!isUuid(input.matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      if (!input.recordKind || input.recordKind.trim().length === 0 || input.recordKind.length > 60) {
        throw new CryptoError("invalid_input", "invalid_record_kind");
      }
      if (input.recordId !== undefined && !isUuid(input.recordId)) throw new CryptoError("invalid_input", "invalid_record_id");
      const plaintext = Buffer.isBuffer(input.plaintext) ? input.plaintext : Buffer.from(input.plaintext, "utf8");
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterVisible(client, input.matterId);
        const { keyVersion } = await getOrCreateKey(client, current, input.matterId, at);
        let expiresAt: Date | null;
        if (input.expiresAt !== undefined) {
          if (input.expiresAt === null) {
            expiresAt = null;
          } else {
            expiresAt = new Date(input.expiresAt);
            if (Number.isNaN(expiresAt.getTime())) throw new CryptoError("invalid_input", "invalid_expires_at");
          }
        } else {
          expiresAt = input.applyRetention === false ? null : rowExpiresAt(input.recordKind, at);
        }
        const saved = await insertEncryptedRecord(client, current, input.matterId, {
          recordKind: input.recordKind,
          columnId: input.columnId ?? null,
          recordId: input.recordId ?? null,
          plaintext,
          keyVersion,
          metadata: input.metadata ?? {},
          expiresAt,
          at,
        });
        return {
          recordId: saved.recordId,
          matterId: input.matterId,
          keyVersion: saved.keyVersion,
          aad: saved.aad,
          expiresAt: expiresAt ? expiresAt.toISOString() : null,
        };
      });
    },

    async encryptColumn(matterId: string, columnId: string, plaintext: Buffer | string): Promise<{ recordId: string; keyVersion: number; aad: string }> {
      if (!isUuid(matterId) || !columnId || columnId.length > 80) throw new CryptoError("invalid_input", "invalid_column");
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterVisible(client, matterId);
        const { keyVersion } = await getOrCreateKey(client, current, matterId, at);
        const saved = await insertEncryptedRecord(client, current, matterId, {
          recordKind: "column",
          columnId,
          plaintext: Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8"),
          keyVersion,
          at,
        });
        return { recordId: saved.recordId, keyVersion: saved.keyVersion, aad: saved.aad };
      });
    },

    async decryptColumn(matterId: string, columnId: string): Promise<Buffer> {
      if (!isUuid(matterId) || !columnId) throw new CryptoError("invalid_input", "invalid_column");
      const current = await actor();
      return runAs(current, async (client) => {
        const res = await client.query<RecordRow>(
          `SELECT * FROM patent.matter_encrypted_records
            WHERE tenant_id = $1 AND matter_id = $2 AND record_kind = 'column' AND column_id = $3`,
          [current.tenantId, matterId, columnId],
        );
        const row = res.rows[0];
        if (!row || row.purged_at) throw new CryptoError("record_not_found");
        const expectedAad = buildColumnAad(matterId, columnId);
        if (row.aad !== expectedAad) throw new CryptoError("invalid_aad");
        const { dek } = await loadDek(client, current, matterId, row.key_version);
        return aesGcmDecrypt(dek, Buffer.from(row.nonce), Buffer.from(row.ciphertext), Buffer.from(row.auth_tag), expectedAad);
      });
    },

    async decryptRecord(recordId: string): Promise<{
      recordId: string;
      matterId: string;
      recordKind: string;
      columnId: string | null;
      keyVersion: number;
      aad: string;
      plaintext: Buffer;
      metadata: Record<string, unknown>;
      expiresAt: string | null;
    }> {
      if (!isUuid(recordId)) throw new CryptoError("record_not_found");
      const current = await actor();
      return runAs(current, async (client) => {
        const res = await client.query<RecordRow>(
          "SELECT * FROM patent.matter_encrypted_records WHERE tenant_id = $1 AND record_id = $2",
          [current.tenantId, recordId],
        );
        const row = res.rows[0];
        if (!row || row.purged_at) throw new CryptoError("record_not_found");
        const { dek } = await loadDek(client, current, row.matter_id, row.key_version);
        const plaintext = aesGcmDecrypt(
          dek, Buffer.from(row.nonce), Buffer.from(row.ciphertext), Buffer.from(row.auth_tag), row.aad,
        );
        return {
          recordId: row.record_id,
          matterId: row.matter_id,
          recordKind: row.record_kind,
          columnId: row.column_id,
          keyVersion: row.key_version,
          aad: row.aad,
          plaintext,
          metadata: row.metadata,
          expiresAt: row.expires_at ? iso(row.expires_at) : null,
        };
      });
    },

    async storeRetentionArtifact(input: {
      matterId: string;
      kind: "raw_search_hit" | "critique_prose" | "fto_prose";
      content: string;
      priorArtIds?: string[];
      metadata?: Record<string, unknown>;
    }): Promise<{ recordId: string; expiresAt: string }> {
      if (!["raw_search_hit", "critique_prose", "fto_prose"].includes(input.kind)) {
        throw new CryptoError("invalid_input", "invalid_retention_kind");
      }
      const expires = rowExpiresAt(input.kind, now());
      if (!expires) throw new CryptoError("invalid_input", "invalid_retention_kind");
      const saved = await operations.encryptRecord({
        matterId: input.matterId,
        recordKind: input.kind,
        plaintext: input.content,
        metadata: { ...(input.metadata ?? {}), priorArtIds: input.priorArtIds ?? [] },
        expiresAt: expires,
        applyRetention: false,
      });
      return { recordId: saved.recordId, expiresAt: expires.toISOString() };
    },

    async putBlob(input: {
      matterId: string;
      blobKey: string;
      plaintext: Buffer | string;
      metadata?: Record<string, unknown>;
      expiresAt?: Date | string | null;
    }): Promise<{ blobId: string; matterId: string; blobKey: string; keyVersion: number; sha256: string; expiresAt: string | null }> {
      if (!isUuid(input.matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const blobKey = normalizeBlobKey(input.blobKey);
      const plaintext = Buffer.isBuffer(input.plaintext) ? input.plaintext : Buffer.from(input.plaintext, "utf8");
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterVisible(client, input.matterId);
        const { keyVersion, dek } = await (async () => {
          const { keyVersion: version } = await getOrCreateKey(client, current, input.matterId, at);
          const loaded = await loadDek(client, current, input.matterId, version);
          return { keyVersion: version, dek: loaded.dek };
        })();
        const aad = buildRecordAad(current.tenantId, input.matterId, blobKey);
        const { nonce, ciphertext, authTag } = aesGcmEncrypt(dek, plaintext, aad);
        const sha = sha256Hex(plaintext);
        await storage.put(storageKey(current.tenantId, input.matterId, blobKey), blobEnvelope(nonce, authTag, ciphertext));
        let expiresAt: Date | null = null;
        if (input.expiresAt !== undefined && input.expiresAt !== null) {
          expiresAt = new Date(input.expiresAt);
          if (Number.isNaN(expiresAt.getTime())) throw new CryptoError("invalid_input", "invalid_expires_at");
        }
        const res = await client.query<{ blob_id: string }>(
          `INSERT INTO patent.matter_blobs
             (tenant_id, matter_id, blob_key, byte_size, content_sha256, key_version, metadata, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (tenant_id, blob_key) DO UPDATE
             SET matter_id = EXCLUDED.matter_id, byte_size = EXCLUDED.byte_size,
                 content_sha256 = EXCLUDED.content_sha256, key_version = EXCLUDED.key_version,
                 metadata = EXCLUDED.metadata, created_at = EXCLUDED.created_at,
                 expires_at = EXCLUDED.expires_at, deleted_at = NULL
           RETURNING blob_id`,
          [
            current.tenantId, input.matterId, blobKey, plaintext.length, sha, keyVersion,
            JSON.stringify(input.metadata ?? {}), at.toISOString(),
            expiresAt ? expiresAt.toISOString() : null,
          ],
        );
        return {
          blobId: res.rows[0].blob_id,
          matterId: input.matterId,
          blobKey,
          keyVersion,
          sha256: sha,
          expiresAt: expiresAt ? expiresAt.toISOString() : null,
        };
      });
    },

    async getBlob(matterId: string, blobKeyInput: string): Promise<{
      blobId: string;
      matterId: string;
      blobKey: string;
      keyVersion: number;
      plaintext: Buffer;
      metadata: Record<string, unknown>;
    }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const blobKey = normalizeBlobKey(blobKeyInput);
      const current = await actor();
      return runAs(current, async (client) => {
        const res = await client.query<BlobRow>(
          `SELECT * FROM patent.matter_blobs
            WHERE tenant_id = $1 AND matter_id = $2 AND blob_key = $3`,
          [current.tenantId, matterId, blobKey],
        );
        const row = res.rows[0];
        if (!row || row.deleted_at) throw new CryptoError("blob_not_found");
        const envelope = await storage.get(storageKey(current.tenantId, matterId, blobKey));
        if (!envelope) throw new CryptoError("blob_not_found");
        const { nonce, authTag, ciphertext } = parseBlobEnvelope(envelope);
        const { dek } = await loadDek(client, current, matterId, row.key_version);
        const plaintext = aesGcmDecrypt(
          dek, nonce, ciphertext, authTag, buildRecordAad(current.tenantId, matterId, blobKey),
        );
        if (!timingSafeEqual(Buffer.from(sha256Hex(plaintext)), Buffer.from(row.content_sha256))) {
          throw new CryptoError("decryption_failed", "blob_integrity_failed");
        }
        return {
          blobId: row.blob_id,
          matterId,
          blobKey,
          keyVersion: row.key_version,
          plaintext,
          metadata: row.metadata,
        };
      });
    },

    async deleteBlob(matterId: string, blobKeyInput: string): Promise<{ deleted: boolean }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const blobKey = normalizeBlobKey(blobKeyInput);
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        if (await hasActiveHold(client, matterId)) throw new CryptoError("litigation_hold_active");
        const res = await client.query<{ blob_id: string }>(
          `UPDATE patent.matter_blobs SET deleted_at = $1
            WHERE tenant_id = $2 AND matter_id = $3 AND blob_key = $4 AND deleted_at IS NULL
            RETURNING blob_id`,
          [at.toISOString(), current.tenantId, matterId, blobKey],
        );
        if (!res.rows[0]) return { deleted: false };
        await storage.delete(storageKey(current.tenantId, matterId, blobKey));
        return { deleted: Boolean(res.rows[0]) };
      });
    },

    async rotateMatterKey(matterId: string, input: { reason: string }): Promise<{
      matterId: string;
      previousVersion: number;
      keyVersion: number;
      reencryptedRecords: number;
      reencryptedBlobs: number;
      reencryptedUploads: number;
    }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const reason = input.reason?.trim();
      if (!reason || reason.length > 1000) throw new CryptoError("rotation_requires_reason");
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterVisible(client, matterId);
        const previousVersion = await activeKeyVersion(client, matterId);
        if (!previousVersion) throw new CryptoError("share_ext_missing", "matter_key_missing");
        const { keyVersion, dek: newDek } = await createNewKey(client, current, matterId, at);
        await client.query(
          "UPDATE patent.matter_dek_shares SET status = 'rotated', rotated_at = $1 WHERE tenant_id = $2 AND matter_id = $3 AND key_version = $4 AND status = 'active'",
          [at.toISOString(), current.tenantId, matterId, previousVersion],
        );
        let reencryptedRecords = 0;
        const records = await client.query<RecordRow>(
          `SELECT * FROM patent.matter_encrypted_records
            WHERE tenant_id = $1 AND matter_id = $2 AND purged_at IS NULL AND key_version = $3`,
          [current.tenantId, matterId, previousVersion],
        );
        for (const row of records.rows) {
          const oldDek = (await loadDek(client, current, matterId, row.key_version)).dek;
          const plaintext = aesGcmDecrypt(
            oldDek, Buffer.from(row.nonce), Buffer.from(row.ciphertext), Buffer.from(row.auth_tag), row.aad,
          );
          const encrypted = aesGcmEncrypt(newDek, plaintext, row.aad);
          await client.query(
            `UPDATE patent.matter_encrypted_records
                SET key_version = $1, nonce = $2, ciphertext = $3, auth_tag = $4
              WHERE record_id = $5`,
            [keyVersion, encrypted.nonce, encrypted.ciphertext, encrypted.authTag, row.record_id],
          );
          reencryptedRecords += 1;
        }
        let reencryptedBlobs = 0;
        const blobs = await client.query<BlobRow>(
          `SELECT * FROM patent.matter_blobs
            WHERE tenant_id = $1 AND matter_id = $2 AND deleted_at IS NULL AND key_version = $3`,
          [current.tenantId, matterId, previousVersion],
        );
        for (const row of blobs.rows) {
          const objectKey = storageKey(current.tenantId, matterId, row.blob_key);
          const envelope = await storage.get(objectKey);
          if (!envelope) throw new CryptoError("blob_not_found");
          const parsed = parseBlobEnvelope(envelope);
          const oldDek = (await loadDek(client, current, matterId, row.key_version)).dek;
          const aad = buildRecordAad(current.tenantId, matterId, row.blob_key);
          const plaintext = aesGcmDecrypt(oldDek, parsed.nonce, parsed.ciphertext, parsed.authTag, aad);
          const encrypted = aesGcmEncrypt(newDek, plaintext, aad);
          await storage.put(objectKey, blobEnvelope(encrypted.nonce, encrypted.authTag, encrypted.ciphertext));
          await client.query(
            "UPDATE patent.matter_blobs SET key_version = $1 WHERE blob_id = $2",
            [keyVersion, row.blob_id],
          );
          reencryptedBlobs += 1;
        }
        let reencryptedUploads = 0;
        const hasUploadBlobs = await client.query<{ present: string | null }>(
          "SELECT to_regclass('patent.matter_upload_blobs')::text AS present",
        );
        if (hasUploadBlobs.rows[0]?.present) {
          const uploadRows = await client.query<{
            upload_id: string;
            ciphertext: Buffer;
            nonce: Buffer;
            auth_tag: Buffer;
            key_version: number;
          }>(
            `SELECT upload_id, ciphertext, nonce, auth_tag, key_version
               FROM patent.matter_upload_blobs
              WHERE tenant_id = $1 AND matter_id = $2
                AND encryption_scheme = 'matter_dek_v1'
                AND extraction_status = 'extracted'
                AND key_version = $3`,
            [current.tenantId, matterId, previousVersion],
          );
          for (const row of uploadRows.rows) {
            const oldDek = (await loadDek(client, current, matterId, row.key_version)).dek;
            const uploadAad = `${current.tenantId}|${matterId}|${row.upload_id}`.toLowerCase();
            const plaintext = aesGcmDecrypt(
              oldDek, Buffer.from(row.nonce), Buffer.from(row.ciphertext), Buffer.from(row.auth_tag), uploadAad,
            );
            const encrypted = aesGcmEncrypt(newDek, plaintext, uploadAad);
            await client.query(
              `UPDATE patent.matter_upload_blobs
                  SET key_version = $1, ciphertext = $2, nonce = $3, auth_tag = $4
                WHERE tenant_id = $5 AND matter_id = $6 AND upload_id = $7`,
              [keyVersion, encrypted.ciphertext, encrypted.nonce, encrypted.authTag, current.tenantId, matterId, row.upload_id],
            );
            reencryptedUploads += 1;
          }
        }
        await recordAudit(client, {
          tenantId: current.tenantId,
          matterId,
          actorUserId: current.userId,
          eventType: "dek_rotated",
          subjectId: matterId,
          reason,
          details: { previousVersion, keyVersion, reencryptedRecords, reencryptedBlobs, reencryptedUploads },
          createdAt: at,
        });
        return { matterId, previousVersion, keyVersion, reencryptedRecords, reencryptedBlobs, reencryptedUploads };
      });
    },

    async activateLitigationHold(matterId: string, input: { reason: string }): Promise<{
      holdId: string;
      matterId: string;
      status: "active";
      activatedAt: string;
    }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const reason = input.reason?.trim();
      if (!reason || reason.length > 1000) throw new CryptoError("invalid_input", "reason_required");
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterInTenant(client, current, matterId);
        const eligible = await canActOnHold(client, current, matterId);
        if (!eligible) throw new CryptoError("not_authorized_for_hold");
        const existing = await client.query<{ hold_id: string; activated_at: Date }>(
          "SELECT hold_id, activated_at FROM patent.litigation_holds WHERE matter_id = $1 AND status = 'active'",
          [matterId],
        );
        if (existing.rows[0]) {
          return {
            holdId: existing.rows[0].hold_id,
            matterId,
            status: "active" as const,
            activatedAt: iso(existing.rows[0].activated_at),
          };
        }
        const holdId = randomUUID();
        await client.query(
          `INSERT INTO patent.litigation_holds
             (hold_id, tenant_id, matter_id, status, reason, activated_by_user_id, activated_at)
           VALUES ($1, $2, $3, 'active', $4, $5, $6)`,
          [holdId, current.tenantId, matterId, reason, current.userId, at.toISOString()],
        );
        await client.query(
          `INSERT INTO patent.litigation_hold_events
             (tenant_id, matter_id, hold_id, event_type, actor_user_id, reason, details, created_at)
           VALUES ($1, $2, $3, 'activated', $4, $5, '{}'::jsonb, $6)`,
          [current.tenantId, matterId, holdId, current.userId, reason, at.toISOString()],
        );
        await recordAudit(client, {
          tenantId: current.tenantId,
          matterId,
          actorUserId: current.userId,
          eventType: "litigation_hold_activated",
          subjectId: holdId,
          reason,
          createdAt: at,
        });
        return { holdId, matterId, status: "active" as const, activatedAt: at.toISOString() };
      });
    },

    async releaseLitigationHold(matterId: string, input: { reason: string; holdId?: string }): Promise<{
      holdId: string;
      matterId: string;
      released: boolean;
      requiresSecondApproval: boolean;
      releasedAt: string | null;
    }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const reason = input.reason?.trim();
      if (!reason || reason.length > 1000) throw new CryptoError("invalid_input", "reason_required");
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterInTenant(client, current, matterId);
        const holdRes = await client.query<{ hold_id: string; status: string }>(
          `SELECT hold_id, status FROM patent.litigation_holds
            WHERE matter_id = $1 AND status = 'active' AND ($2::uuid IS NULL OR hold_id = $2) FOR UPDATE`,
          [matterId, input.holdId ?? null],
        );
        const hold = holdRes.rows[0];
        if (!hold) throw new CryptoError("hold_not_active");
        const eligible = await canActOnHold(client, current, matterId);
        if (!eligible) throw new CryptoError("not_authorized_for_hold");
        if (current.tenantKind === "personal") {
          await recordAudit(client, {
            tenantId: current.tenantId,
            matterId,
            actorUserId: current.userId,
            eventType: "litigation_hold_release_requested",
            subjectId: hold.hold_id,
            reason,
            createdAt: at,
          });
          await releaseHold(client, current, hold.hold_id, matterId, reason, at);
          return {
            holdId: hold.hold_id,
            matterId,
            released: true,
            requiresSecondApproval: false,
            releasedAt: at.toISOString(),
          };
        }
        const events = await client.query<{ event_type: string; actor_user_id: string }>(
          `SELECT event_type, actor_user_id FROM patent.litigation_hold_events
            WHERE hold_id = $1 ORDER BY created_at, event_id`,
          [hold.hold_id],
        );
        const requests = events.rows.filter((row) => row.event_type === "release_requested");
        const first = requests[0];
        if (!first) {
          await client.query(
            `INSERT INTO patent.litigation_hold_events
               (tenant_id, matter_id, hold_id, event_type, actor_user_id, reason, details, created_at)
             VALUES ($1, $2, $3, 'release_requested', $4, $5, '{}'::jsonb, $6)`,
            [current.tenantId, matterId, hold.hold_id, current.userId, reason, at.toISOString()],
          );
          await recordAudit(client, {
            tenantId: current.tenantId,
            matterId,
            actorUserId: current.userId,
            eventType: "litigation_hold_release_requested",
            subjectId: hold.hold_id,
            reason,
            createdAt: at,
          });
          return {
            holdId: hold.hold_id,
            matterId,
            released: false,
            requiresSecondApproval: true,
            releasedAt: null,
          };
        }
        if (first.actor_user_id === current.userId) throw new CryptoError("second_approver_required");
        await client.query(
          `INSERT INTO patent.litigation_hold_events
             (tenant_id, matter_id, hold_id, event_type, actor_user_id, reason, details, created_at)
           VALUES ($1, $2, $3, 'released', $4, $5, $6::jsonb, $7)`,
          [
            current.tenantId, matterId, hold.hold_id, current.userId, reason,
            JSON.stringify({ requestedByUserId: first.actor_user_id }),
            at.toISOString(),
          ],
        );
        await client.query(
          "UPDATE patent.litigation_holds SET status = 'released', released_at = $1 WHERE hold_id = $2",
          [at.toISOString(), hold.hold_id],
        );
        await recordAudit(client, {
          tenantId: current.tenantId,
          matterId,
          actorUserId: current.userId,
          eventType: "litigation_hold_released",
          subjectId: hold.hold_id,
          reason,
          details: { requestedByUserId: first.actor_user_id, approvedByUserId: current.userId },
          createdAt: at,
        });
        return {
          holdId: hold.hold_id,
          matterId,
          released: true,
          requiresSecondApproval: false,
          releasedAt: at.toISOString(),
        };
      });
    },

    async getLitigationHold(matterId: string): Promise<{
      active: boolean;
      holdId: string | null;
      activatedAt: string | null;
      reason: string | null;
      releaseRequestedBy: string | null;
      events: Array<{ eventType: string; actorUserId: string; reason: string; createdAt: string }>;
    }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterInTenant(client, current, matterId);
        const res = await client.query<{ hold_id: string; status: string; reason: string; activated_at: Date }>(
          `SELECT hold_id, status, reason, activated_at FROM patent.litigation_holds
            WHERE matter_id = $1 ORDER BY activated_at DESC LIMIT 1`,
          [matterId],
        );
        const row = res.rows[0];
        if (!row) {
          return { active: false, holdId: null, activatedAt: null, reason: null, releaseRequestedBy: null, events: [] };
        }
        const events = await client.query<{ event_type: string; actor_user_id: string; reason: string; created_at: Date }>(
          `SELECT event_type, actor_user_id, reason, created_at FROM patent.litigation_hold_events
            WHERE hold_id = $1
            ORDER BY created_at,
                     CASE event_type WHEN 'activated' THEN 0 WHEN 'release_requested' THEN 1 WHEN 'released' THEN 2 ELSE 3 END`,
          [row.hold_id],
        );
        const active = row.status === "active";
        const request = events.rows.find((event) => event.event_type === "release_requested");
        return {
          active,
          holdId: row.hold_id,
          activatedAt: iso(row.activated_at),
          reason: row.reason,
          releaseRequestedBy: active ? (request?.actor_user_id ?? null) : null,
          events: events.rows.map((event) => ({
            eventType: event.event_type,
            actorUserId: event.actor_user_id,
            reason: event.reason,
            createdAt: iso(event.created_at),
          })),
        };
      });
    },

    async requestDeletion(matterId: string, input: { reason?: string } = {}): Promise<{
      matterId: string;
      status: "pending_deletion";
      deletionRequestedAt: string;
      deletionGraceUntil: string;
      erasureDeadline: string;
    }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterVisible(client, matterId);
        if (await hasActiveHold(client, matterId)) throw new CryptoError("litigation_hold_active");
        const graceUntil = new Date(at.getTime() + DELETION_GRACE_MS);
        await ensureLifecycleRow(client, current, matterId, at);
        await client.query(
          `UPDATE patent.matter_lifecycle
              SET status = 'pending_deletion', deletion_requested_at = $1, deletion_grace_until = $2,
                  updated_at = $1
            WHERE tenant_id = $3 AND matter_id = $4`,
          [at.toISOString(), graceUntil.toISOString(), current.tenantId, matterId],
        );
        await recordAudit(client, {
          tenantId: current.tenantId,
          matterId,
          actorUserId: current.userId,
          eventType: "matter_deletion_requested",
          subjectId: matterId,
          reason: input.reason?.trim() || null,
          details: { deletionGraceUntil: graceUntil.toISOString() },
          createdAt: at,
        });
        return {
          matterId,
          status: "pending_deletion" as const,
          deletionRequestedAt: at.toISOString(),
          deletionGraceUntil: graceUntil.toISOString(),
          erasureDeadline: new Date(at.getTime() + DELETION_COMPLETION_WINDOW_MS).toISOString(),
        };
      });
    },

    async cancelDeletion(matterId: string): Promise<{ matterId: string; status: "active" }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatterVisible(client, matterId);
        const res = await client.query<{ status: string }>(
          "SELECT status FROM patent.matter_lifecycle WHERE tenant_id = $1 AND matter_id = $2",
          [current.tenantId, matterId],
        );
        if (res.rows[0]?.status === "erased") throw new CryptoError("deletion_erased");
        await client.query(
          `UPDATE patent.matter_lifecycle
              SET status = 'active', deletion_requested_at = NULL, deletion_grace_until = NULL, updated_at = $1
            WHERE tenant_id = $2 AND matter_id = $3`,
          [at.toISOString(), current.tenantId, matterId],
        );
        return { matterId, status: "active" as const };
      });
    },

    async processDeletions(): Promise<{
      erased: Array<{ matterId: string; cryptoErasedAt: string; blobsDeleted: number; workosPurged: boolean }>;
      skippedByHold: number;
      notDue: number;
    }> {
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        const due = await client.query<{
          matter_id: string;
          deletion_requested_at: Date;
          deletion_grace_until: Date;
        }>(
          `SELECT matter_id, deletion_requested_at, deletion_grace_until
             FROM patent.matter_lifecycle
            WHERE tenant_id = $1 AND status = 'pending_deletion' AND deletion_grace_until <= $2
            ORDER BY deletion_grace_until, matter_id`,
          [current.tenantId, at.toISOString()],
        );
        const pending = await client.query<{ matter_id: string }>(
          `SELECT matter_id FROM patent.matter_lifecycle
            WHERE tenant_id = $1 AND status = 'pending_deletion' AND deletion_grace_until > $2`,
          [current.tenantId, at.toISOString()],
        );
        const erased: Array<{ matterId: string; cryptoErasedAt: string; blobsDeleted: number; workosPurged: boolean }> = [];
        let skippedByHold = 0;
        for (const row of due.rows) {
          if (await hasActiveHold(client, row.matter_id)) {
            skippedByHold += 1;
            continue;
          }
          const keyVersions = await client.query<{ key_version: number }>(
            "SELECT key_version FROM patent.matter_dek_shares WHERE tenant_id = $1 AND matter_id = $2",
            [current.tenantId, row.matter_id],
          );
          await resolveKeyCustody().deleteAllExternalShares(row.matter_id);
          cache.evict(row.matter_id);
          await client.query(
            "UPDATE patent.matter_dek_shares SET status = 'erased', erased_at = $1 WHERE tenant_id = $2 AND matter_id = $3 AND status <> 'erased'",
            [at.toISOString(), current.tenantId, row.matter_id],
          );
          const blobs = await client.query<{ blob_id: string; blob_key: string }>(
            "SELECT blob_id, blob_key FROM patent.matter_blobs WHERE tenant_id = $1 AND matter_id = $2 AND deleted_at IS NULL",
            [current.tenantId, row.matter_id],
          );
          for (const blob of blobs.rows) {
            await storage.delete(storageKey(current.tenantId, row.matter_id, blob.blob_key));
          }
          await client.query(
            "UPDATE patent.matter_blobs SET deleted_at = $1 WHERE tenant_id = $2 AND matter_id = $3 AND deleted_at IS NULL",
            [at.toISOString(), current.tenantId, row.matter_id],
          );
          const hasUploadBlobs = await client.query<{ present: string | null }>(
            "SELECT to_regclass('patent.matter_upload_blobs')::text AS present",
          );
          if (hasUploadBlobs.rows[0]?.present) {
            await client.query(
              `UPDATE patent.matter_upload_blobs
                  SET extracted_text = NULL, ciphertext = ''::bytea,
                      nonce = ''::bytea, auth_tag = ''::bytea, extraction_status = 'skipped'
                WHERE tenant_id = $1 AND matter_id = $2 AND extraction_status <> 'skipped'`,
              [current.tenantId, row.matter_id],
            );
          }
          const requestedAt = new Date(row.deletion_requested_at);
          const purged = await workos.purgeMatter({
            tenantId: current.tenantId,
            matterId: row.matter_id,
            requestedAt,
            erasedAt: at,
          });
          await client.query(
            `UPDATE patent.matter_lifecycle
                SET status = 'erased', crypto_erased_at = $1, blobs_deleted_at = $1,
                    workos_purged_at = $2, updated_at = $1
              WHERE tenant_id = $3 AND matter_id = $4`,
            [at.toISOString(), purged ? at.toISOString() : null, current.tenantId, row.matter_id],
          );
          await recordAudit(client, {
            tenantId: current.tenantId,
            matterId: row.matter_id,
            actorUserId: current.userId,
            eventType: "matter_erased",
            subjectId: row.matter_id,
            details: {
              keyVersionsErased: keyVersions.rows.length,
              blobsDeleted: blobs.rows.length,
              workosPurged: purged,
              within30Days: at.getTime() <= requestedAt.getTime() + DELETION_COMPLETION_WINDOW_MS,
            },
            createdAt: at,
          });
          erased.push({
            matterId: row.matter_id,
            cryptoErasedAt: at.toISOString(),
            blobsDeleted: blobs.rows.length,
            workosPurged: purged,
          });
        }
        return { erased, skippedByHold, notDue: pending.rows.length };
      });
    },

    async getDeletionStatus(matterId: string): Promise<{
      status: "active" | "pending_deletion" | "erased";
      deletionRequestedAt: string | null;
      deletionGraceUntil: string | null;
      erasureDeadline: string | null;
      cryptoErasedAt: string | null;
      blobsDeletedAt: string | null;
      workosPurgedAt: string | null;
    }> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const current = await actor();
      return runAs(current, async (client) => {
        const res = await client.query<{
          status: "active" | "pending_deletion" | "erased";
          deletion_requested_at: Date | null;
          deletion_grace_until: Date | null;
          crypto_erased_at: Date | null;
          blobs_deleted_at: Date | null;
          workos_purged_at: Date | null;
        }>(
          "SELECT status, deletion_requested_at, deletion_grace_until, crypto_erased_at, blobs_deleted_at, workos_purged_at FROM patent.matter_lifecycle WHERE tenant_id = $1 AND matter_id = $2",
          [current.tenantId, matterId],
        );
        const row = res.rows[0];
        if (!row) {
          return {
            status: "active",
            deletionRequestedAt: null,
            deletionGraceUntil: null,
            erasureDeadline: null,
            cryptoErasedAt: null,
            blobsDeletedAt: null,
            workosPurgedAt: null,
          };
        }
        const requested = row.deletion_requested_at ? new Date(row.deletion_requested_at) : null;
        return {
          status: row.status,
          deletionRequestedAt: requested ? requested.toISOString() : null,
          deletionGraceUntil: row.deletion_grace_until ? iso(row.deletion_grace_until) : null,
          erasureDeadline: requested ? new Date(requested.getTime() + DELETION_COMPLETION_WINDOW_MS).toISOString() : null,
          cryptoErasedAt: row.crypto_erased_at ? iso(row.crypto_erased_at) : null,
          blobsDeletedAt: row.blobs_deleted_at ? iso(row.blobs_deleted_at) : null,
          workosPurgedAt: row.workos_purged_at ? iso(row.workos_purged_at) : null,
        };
      });
    },

    async runRetention(): Promise<{
      purgedRecords: number;
      purgedBlobs: number;
      extractedPriorArtIds: string[];
      skippedByHold: number;
    }> {
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        const holds = await client.query<{ matter_id: string }>(
          "SELECT matter_id FROM patent.litigation_holds WHERE tenant_id = $1 AND status = 'active'",
          [current.tenantId],
        );
        const heldMatters = new Set(holds.rows.map((row) => row.matter_id));
        const candidates = await client.query<RecordRow>(
          `SELECT * FROM patent.matter_encrypted_records
            WHERE tenant_id = $1 AND purged_at IS NULL AND expires_at IS NOT NULL AND expires_at <= $2
            ORDER BY expires_at, record_id`,
          [current.tenantId, at.toISOString()],
        );
        const extractedPriorArtIds: string[] = [];
        let purgedRecords = 0;
        let purgedBlobs = 0;
        let skippedByHold = 0;
        for (const row of candidates.rows) {
          if (heldMatters.has(row.matter_id)) {
            skippedByHold += 1;
            continue;
          }
          if (row.record_kind === "critique_prose" || row.record_kind === "fto_prose") {
            const ids = Array.isArray(row.metadata?.priorArtIds) ? row.metadata.priorArtIds : [];
            for (const id of ids) {
              if (typeof id !== "string" || id.trim().length === 0 || id.length > 200) continue;
              const inserted = await client.query(
                `INSERT INTO patent.prior_art_review_queue
                   (tenant_id, matter_id, reference_id, source_kind, metadata, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (tenant_id, matter_id, reference_id, source_kind) DO NOTHING`,
                [current.tenantId, row.matter_id, id.trim(), row.record_kind, JSON.stringify({ extractedAt: at.toISOString() }), at.toISOString()],
              );
              if (inserted.rowCount) extractedPriorArtIds.push(id.trim());
            }
          }
          await client.query(
            `UPDATE patent.matter_encrypted_records
                SET ciphertext = ''::bytea, nonce = ''::bytea, auth_tag = ''::bytea,
                    purged_at = $1, metadata = $2
              WHERE record_id = $3`,
            [at.toISOString(), JSON.stringify({ retainedPriorArtIds: row.metadata?.priorArtIds ?? [] }), row.record_id],
          );
          purgedRecords += 1;
        }
        const blobs = await client.query<BlobRow>(
          `SELECT * FROM patent.matter_blobs
            WHERE tenant_id = $1 AND deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= $2
            ORDER BY expires_at, blob_id`,
          [current.tenantId, at.toISOString()],
        );
        for (const blob of blobs.rows) {
          if (heldMatters.has(blob.matter_id)) {
            skippedByHold += 1;
            continue;
          }
          await storage.delete(storageKey(current.tenantId, blob.matter_id, blob.blob_key));
          await client.query("UPDATE patent.matter_blobs SET deleted_at = $1 WHERE blob_id = $2", [at.toISOString(), blob.blob_id]);
          purgedBlobs += 1;
        }
        await client.query(
          `UPDATE patent.matter_lifecycle SET last_retention_at = $1, updated_at = $1 WHERE tenant_id = $2`,
          [at.toISOString(), current.tenantId],
        );
        return { purgedRecords, purgedBlobs, extractedPriorArtIds, skippedByHold };
      });
    },

    async priorArtQueue(matterId: string): Promise<Array<{ referenceId: string; sourceKind: string; createdAt: string }>> {
      if (!isUuid(matterId)) throw new CryptoError("invalid_input", "invalid_matter_id");
      const current = await actor();
      return runAs(current, async (client) => {
        const rows = await client.query<{ reference_id: string; source_kind: string; created_at: Date }>(
          "SELECT reference_id, source_kind, created_at FROM patent.prior_art_review_queue WHERE tenant_id = $1 AND matter_id = $2 ORDER BY created_at, reference_id",
          [current.tenantId, matterId],
        );
        return rows.rows.map((row) => ({
          referenceId: row.reference_id,
          sourceKind: row.source_kind,
          createdAt: iso(row.created_at),
        }));
      });
    },
  };

  async function canActOnHold(client: PoolClient, current: Actor, matterId: string): Promise<boolean> {
    const result = await client.query<{ ok: boolean }>(
      "SELECT patent.can_act_on_litigation_hold($1, $2) AS ok",
      [current.tenantId, matterId],
    );
    return result.rows[0]?.ok === true;
  }

  async function releaseHold(
    client: PoolClient,
    current: Actor,
    holdId: string,
    matterId: string,
    reason: string,
    at: Date,
  ): Promise<void> {
    await client.query(
      `INSERT INTO patent.litigation_hold_events
         (tenant_id, matter_id, hold_id, event_type, actor_user_id, reason, details, created_at)
       VALUES ($1, $2, $3, 'released', $4, $5, '{}'::jsonb, $6)`,
      [current.tenantId, matterId, holdId, current.userId, reason, at.toISOString()],
    );
    await client.query(
      "UPDATE patent.litigation_holds SET status = 'released', released_at = $1 WHERE hold_id = $2",
      [at.toISOString(), holdId],
    );
    await recordAudit(client, {
      tenantId: current.tenantId,
      matterId,
      actorUserId: current.userId,
      eventType: "litigation_hold_released",
      subjectId: holdId,
      reason,
      createdAt: at,
    });
  }

  async function ensureLifecycleRow(client: PoolClient, current: Actor, matterId: string, at: Date): Promise<void> {
    await client.query(
      `INSERT INTO patent.matter_lifecycle (tenant_id, matter_id, status, updated_at)
       VALUES ($1, $2, 'active', $3)
       ON CONFLICT (tenant_id, matter_id) DO NOTHING`,
      [current.tenantId, matterId, at.toISOString()],
    );
  }

  return operations;
}

export type CryptoOperations = ReturnType<typeof makeCryptoOperations>;
