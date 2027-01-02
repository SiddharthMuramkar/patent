import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import {
  ensureMatterKeyOnClient,
  loadDekOnClient,
  localKeyCustodyAllowed,
  type KeyCustodyPort,
} from "./crypto";

export { localKeyCustodyAllowed as localUploadKeyAllowed };

type UploadScope = { tenantId: string; matterId: string; uploadId: string };

function aad(scope: UploadScope): Buffer {
  return Buffer.from(`${scope.tenantId}|${scope.matterId}|${scope.uploadId}`.toLowerCase(), "utf8");
}

export async function storeUploadText(
  client: PoolClient,
  input: UploadScope & { content: Buffer; createdAt: Date; keyCustody?: KeyCustodyPort },
): Promise<void> {
  const { keyVersion, dek } = await ensureMatterKeyOnClient(client, {
    tenantId: input.tenantId,
    matterId: input.matterId,
    at: input.createdAt,
    keyCustody: input.keyCustody,
  });
  let ciphertext: Buffer;
  let authTag: Buffer;
  const nonce = randomBytes(12);
  try {
    const cipher = createCipheriv("aes-256-gcm", dek, nonce);
    cipher.setAAD(aad(input));
    ciphertext = Buffer.concat([cipher.update(input.content), cipher.final()]);
    authTag = cipher.getAuthTag();
  } finally {
    dek.fill(0);
  }
  await client.query(
    `INSERT INTO patent.matter_upload_blobs
       (tenant_id, matter_id, upload_id, ciphertext, nonce, auth_tag, key_version, encryption_scheme, extracted_text, extraction_status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'matter_dek_v1', NULL, 'extracted', $8)`,
    [input.tenantId, input.matterId, input.uploadId, ciphertext, nonce, authTag, keyVersion, input.createdAt.toISOString()],
  );
}

export async function readUploadText(
  client: PoolClient,
  scope: UploadScope,
  row: {
    encryption_scheme?: string | null;
    key_version: number | null;
    extracted_text: string | null;
    ciphertext: Buffer | null;
    nonce: Buffer | null;
    auth_tag: Buffer | null;
    extraction_status: string | null;
  },
  options?: { keyCustody?: KeyCustodyPort },
): Promise<string | null> {
  if (row.extraction_status !== "extracted") return null;
  const scheme = row.encryption_scheme ?? (row.key_version === 1 && row.extracted_text !== null ? "legacy_plaintext" : "");
  if (scheme === "legacy_plaintext") {
    return localKeyCustodyAllowed() && process.env.PATENT_LLM_PROVIDER === "synthetic" ? row.extracted_text : null;
  }
  if (scheme !== "matter_dek_v1" || !row.key_version || !row.ciphertext || !row.nonce || !row.auth_tag) {
    throw new Error("upload_encryption_invalid_record");
  }
  const { dek } = await loadDekOnClient(client, {
    tenantId: scope.tenantId,
    matterId: scope.matterId,
    keyVersion: row.key_version,
    keyCustody: options?.keyCustody,
  });
  try {
    const decipher = createDecipheriv("aes-256-gcm", dek, row.nonce);
    decipher.setAAD(aad(scope));
    decipher.setAuthTag(row.auth_tag);
    return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString("utf8");
  } finally {
    dek.fill(0);
  }
}
