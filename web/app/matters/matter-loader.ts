import { getWebDatabasePool } from "../../src/database";
import { isUuid, provisionContext, withTenantContext } from "../../src/tenancy";
import type { StudioUserIdentity } from "../studio-session";

export type LoadedMatter = {
  matterId: string;
  tenantId: string;
  title: string;
  isSample: boolean;
  ownerUserId: string;
  createdAt: string;
  updatedAt: string;
};

export async function loadAuthenticatedMatter(
  user: StudioUserIdentity,
  matterId: string,
): Promise<LoadedMatter | null> {
  if (!isUuid(matterId) || !user.id) return null;
  const pool = getWebDatabasePool();
  const now = new Date();
  const ctx = await provisionContext(pool, { ...user, id: user.id }, now);
  return withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
    const res = await client.query<{
      matter_id: string;
      tenant_id: string;
      title: string;
      is_sample: boolean;
      owner_user_id: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT matter_id, tenant_id, title, is_sample, owner_user_id, created_at, updated_at
         FROM patent.matters
        WHERE matter_id = $1`,
      [matterId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      matterId: row.matter_id,
      tenantId: row.tenant_id,
      title: row.title,
      isSample: row.is_sample,
      ownerUserId: row.owner_user_id,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  });
}
