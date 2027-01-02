import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { jsonError, jsonOk } from "../../../../../../src/api-guard";
import { getWebDatabasePool } from "../../../../../../src/database";
import { isUuid, provisionContext, requireVerifiedIdentity, withTenantContext } from "../../../../../../src/tenancy";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";
import { withTenancy } from "../../../../../../src/workos-tenancy";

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
    return withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
      const m = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
      if (!m.rows[0]) return jsonError(404, "MATTER_NOT_FOUND", "Matter not found.");
      const res = await client.query<Record<string, unknown>>(
        `SELECT u.upload_id, u.filename, u.byte_size, u.content_sha256, u.uploaded_by_user_id, u.created_at,
                b.extraction_status,
                CASE WHEN b.extracted_text IS NOT NULL THEN left(b.extracted_text, 240) ELSE NULL END AS preview_text
           FROM patent.matter_uploads u
           LEFT JOIN patent.matter_upload_blobs b ON b.upload_id = u.upload_id
          WHERE u.tenant_id = $1 AND u.matter_id = $2
          ORDER BY u.created_at DESC`,
        [ctx.tenantId, matterId],
      );
      return jsonOk({
        matterId,
        uploads: res.rows.map((r) => ({
          uploadId: r.upload_id,
          filename: r.filename,
          byteSize: r.byte_size,
          contentSha256: r.content_sha256,
          uploadedByUserId: r.uploaded_by_user_id,
          extractionStatus: r.extraction_status ?? "pending",
          previewText: r.preview_text ?? null,
          createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        })),
      });
    });
  });
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  const rawBody = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const contentText =
    typeof rawBody?.contentText === "string"
      ? rawBody.contentText
      : typeof rawBody?.text === "string"
        ? rawBody.text
        : null;
  const normalizedBody = rawBody ? { ...rawBody } : null;
  if (normalizedBody && contentText !== null && contentText.length > 0) {
    const buf = Buffer.from(contentText, "utf8");
    if (typeof normalizedBody.contentSha256 !== "string") {
      normalizedBody.contentSha256 = createHash("sha256").update(buf).digest("hex");
    }
    if (typeof normalizedBody.byteSize !== "number") {
      normalizedBody.byteSize = buf.byteLength;
    }
  }

  const uploadResponse = await withTenancy(request, async (ops) => ops.upload(matterId, normalizedBody));
  if (uploadResponse.status !== 201 || contentText === null || contentText.trim().length === 0) {
    return uploadResponse;
  }

  // Persist extracted text blob in patent.matter_upload_blobs so the worker can extract KG nodes.
  try {
    const payload = (await uploadResponse.clone().json()) as { uploadId?: string };
    if (payload.uploadId && isUuid(payload.uploadId)) {
      await withWorkosRequest(
        request,
        getWorkosConfig(),
        async (readIdentity) => {
          const identity = await readIdentity();
          if (identity && requireVerifiedIdentity(identity)) {
            const pool = getWebDatabasePool();
            const now = new Date();
            const ctx = await provisionContext(pool, identity, now);
            await withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
              const rawBytes = Buffer.from(contentText, "utf8");
              await client.query(
                `INSERT INTO patent.matter_upload_blobs
                   (tenant_id, matter_id, upload_id, ciphertext, nonce, auth_tag, key_version, extracted_text, extraction_status, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, 1, $7, 'extracted', $8)
                 ON CONFLICT (upload_id) DO UPDATE
                   SET extracted_text = EXCLUDED.extracted_text, extraction_status = 'extracted'`,
                [ctx.tenantId, matterId, payload.uploadId, rawBytes, Buffer.alloc(12), Buffer.alloc(16), contentText, now.toISOString()],
              );
            });
          }
          return new Response(null, { status: 204 });
        },
        { skipCsrf: true },
      );
    }
  } catch {
    // Metadata upload already succeeded; blob enrichment is best-effort.
  }
  return uploadResponse;
}
