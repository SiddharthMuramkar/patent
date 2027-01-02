import { jsonOk } from "../../../src/api-guard";
import { getWebDatabasePool } from "../../../src/database";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await getWebDatabasePool().query("SELECT 1");
    return jsonOk({ status: "ok", db: "ok" }, 200);
  } catch {
    return jsonOk({ status: "degraded", db: "error" }, 503);
  }
}
