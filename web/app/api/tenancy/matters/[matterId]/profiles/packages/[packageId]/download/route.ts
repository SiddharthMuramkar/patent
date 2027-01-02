import type { NextRequest } from "next/server";
import { jsonError } from "../../../../../../../../../src/api-guard";
import { getWebDatabasePool } from "../../../../../../../../../src/database";
import { isUuid, provisionContext, requireVerifiedIdentity, withTenantContext } from "../../../../../../../../../src/tenancy";
import { getWorkosConfig } from "../../../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../../../src/workos-request";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ matterId: string; packageId: string }> },
) {
  const { matterId, packageId } = await context.params;
  const requestedFilename = new URL(request.url).searchParams.get("filename")?.trim() || null;

  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = await readIdentity();
    if (!identity) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    if (!requireVerifiedIdentity(identity)) return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue.");
    if (!isUuid(matterId) || !isUuid(packageId)) return jsonError(404, "ARTIFACT_NOT_FOUND", "Package artifact not found.");

    const pool = getWebDatabasePool();
    const now = new Date();
    const ctx = await provisionContext(pool, identity, now);
    return withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
      const res = requestedFilename
        ? await client.query<{ filename: string; content_type: string; content_bytes: Buffer }>(
            `SELECT filename, content_type, content_bytes
               FROM patent.profile_package_artifacts
              WHERE tenant_id = $1 AND matter_id = $2 AND package_id = $3 AND filename = $4
              ORDER BY created_at DESC LIMIT 1`,
            [ctx.tenantId, matterId, packageId, requestedFilename],
          )
        : await client.query<{ filename: string; content_type: string; content_bytes: Buffer }>(
            `SELECT filename, content_type, content_bytes
               FROM patent.profile_package_artifacts
              WHERE tenant_id = $1 AND matter_id = $2 AND package_id = $3
              ORDER BY created_at DESC LIMIT 1`,
            [ctx.tenantId, matterId, packageId],
          );
      const row = res.rows[0];
      if (!row) return jsonError(404, "ARTIFACT_NOT_FOUND", "No binary artifact rendered yet for this profile package.");
      const safeName = row.filename.replace(/[^A-Za-z0-9._-]/g, "_");
      const bytes = Buffer.from(row.content_bytes);
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "content-type": row.content_type,
          "content-disposition": `attachment; filename="${safeName}"`,
          "content-length": String(bytes.byteLength),
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    });
  });
}
