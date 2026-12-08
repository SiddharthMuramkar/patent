import type { Pool } from "pg";

export async function reservePublicReferenceAttempt(pool: Pool, dailyLimit: number): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO patent.public_reference_quota AS quota (singleton, utc_day, sends)
     VALUES (true, (statement_timestamp() AT TIME ZONE 'UTC')::date, 1)
     ON CONFLICT (singleton) DO UPDATE SET utc_day = EXCLUDED.utc_day,
       sends = CASE WHEN EXCLUDED.utc_day = quota.utc_day THEN quota.sends + 1 ELSE 1 END
     WHERE EXCLUDED.utc_day > quota.utc_day OR (EXCLUDED.utc_day = quota.utc_day AND quota.sends < $1)
     RETURNING sends`,
    [dailyLimit],
  );
  return result.rowCount === 1;
}
