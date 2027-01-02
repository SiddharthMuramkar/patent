import type { NextRequest } from "next/server";
import { jsonError, jsonOk, readJsonBody } from "../../../../../../src/api-guard";
import { getWebDatabasePool } from "../../../../../../src/database";
import { isUuid, provisionContext, requireVerifiedIdentity, withTenantContext } from "../../../../../../src/tenancy";
import { readUploadText } from "../../../../../../src/upload-content";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";
import { withTenancy } from "../../../../../../src/workos-tenancy";

type UploadRow = {
  upload_id: string;
  filename: string;
  byte_size: number;
  content_sha256: string;
  uploaded_by_user_id: string;
  created_at: Date | string;
  extraction_status: string | null;
  ciphertext: Buffer | null;
  nonce: Buffer | null;
  auth_tag: Buffer | null;
  key_version: number | null;
  encryption_scheme: string | null;
  extracted_text: string | null;
};

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = await readIdentity();
    if (!identity) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    if (!requireVerifiedIdentity(identity)) return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue.");
    if (!isUuid(matterId)) return jsonError(404, "MATTER_NOT_FOUND", "Matter not found.");
    const pool = getWebDatabasePool();
    const now = new Date();
    const ctx = await provisionContext(pool, identity, now);
    try {
      return await withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
        const m = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
        if (!m.rows[0]) return jsonError(404, "MATTER_NOT_FOUND", "Matter not found.");
        const res = await client.query<UploadRow>(
          `SELECT u.upload_id, u.filename, u.byte_size, u.content_sha256, u.uploaded_by_user_id, u.created_at,
                  b.extraction_status, b.ciphertext, b.nonce, b.auth_tag, b.key_version, b.encryption_scheme, b.extracted_text
             FROM patent.matter_uploads u
             LEFT JOIN patent.matter_upload_blobs b
               ON b.upload_id = u.upload_id AND b.tenant_id = u.tenant_id AND b.matter_id = u.matter_id
            WHERE u.tenant_id = $1 AND u.matter_id = $2
            ORDER BY u.created_at DESC`,
          [ctx.tenantId, matterId],
        );
        const uploads = [];
        for (const r of res.rows) {
          const text = await readUploadText(client, { tenantId: ctx.tenantId, matterId, uploadId: r.upload_id }, r);
          uploads.push({
            uploadId: r.upload_id,
            filename: r.filename,
            byteSize: r.byte_size,
            contentSha256: r.content_sha256,
            uploadedByUserId: r.uploaded_by_user_id,
            extractionStatus: r.extraction_status ?? "pending",
            previewText: text?.slice(0, 240) ?? null,
            createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
          });
        }
        return jsonOk({ matterId, uploads });
      });
    } catch {
      return jsonError(503, "UPLOADS_UNAVAILABLE", "Could not read the encrypted disclosure files.");
    }
  });
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withTenancy(request, async (ops) => {
    const parsed = await readJsonBody(request, 2 * 1024 * 1024);
    if (!parsed.ok) return parsed.response;
    return ops.upload(matterId, parsed.value);
  });
}
