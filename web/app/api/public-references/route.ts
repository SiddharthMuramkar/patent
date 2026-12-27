import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../src/database";
import { readLookupPolicy } from "../../../src/public-reference-approval";
import { reservePublicReferenceAttempt } from "../../../src/public-reference-quota";
import { makePublicReferenceLookup } from "../../../src/public-references";
import { getWorkosConfig } from "../../../src/workos-config";
import { withWorkosRequest } from "../../../src/workos-request";

export function POST(request: NextRequest) {
  const access = getWorkosConfig();
  return withWorkosRequest(request, access, (identity) => makePublicReferenceLookup({
    access,
    identity,
    policy: () => access ? readLookupPolicy(access.origin) : null,
    reserve: (limit) => reservePublicReferenceAttempt(getWebDatabasePool(), limit),
    send: fetch,
  })(request));
}
