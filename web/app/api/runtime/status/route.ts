import { jsonOk, getAccessConfig } from "../../../../src/api-guard";
import { getRuntimeStatus } from "../../../../src/matter-workflows";

export const dynamic = "force-dynamic";

export async function GET() {
  const runtime = getRuntimeStatus();
  const access = getAccessConfig();
  return jsonOk({
    ...runtime,
    accessMode: access.accessMode,
  });
}
