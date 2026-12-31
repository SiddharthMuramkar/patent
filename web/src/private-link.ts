import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import { checkEnterpriseGate } from "./enterprise-governance";
import {
  isNonEmptyText,
  provisionContext,
  requireVerifiedIdentity,
  withTenantContext,
} from "./tenancy";

export const privateLinkServices = ["neon", "kms", "s3", "siem"] as const;
export type PrivateLinkService = (typeof privateLinkServices)[number];

export const privateLinkProviders = ["vercel_secure_compute", "render_private_links"] as const;
export type PrivateLinkProvider = (typeof privateLinkProviders)[number];

export const privateLinkRegions = ["us-east-1", "us-west-2"] as const;
export type PrivateLinkRegion = (typeof privateLinkRegions)[number];

export const publicEndpoints: Record<PrivateLinkService, string> = {
  neon: "https://api.neon.public.invalid",
  kms: "https://kms.us-east-1.amazonaws.com",
  s3: "https://s3.us-east-1.amazonaws.com",
  siem: "https://siem.public.invalid",
};

export type PrivateLinkRoute = {
  mode: "privatelink" | "public";
  service: PrivateLinkService;
  endpoint: string;
  region: string | null;
  configId: string | null;
};

export type PrivateLinkOptions = {
  now?: () => Date;
  fetch?: typeof fetch;
  requirePrivateLinkByDefault?: boolean;
};

const regionTokenPattern = /us-[a-z]+-[0-9]/;

const noStore = { "cache-control": "private, no-store" };
function reply(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: noStore });
}
function failure(status: number, error: string, extra?: Record<string, unknown>): Response {
  return reply({ error, ...(extra ?? {}) }, status);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class PrivateLinkError extends Error {
  constructor(public readonly status: number, public readonly code: string, public readonly extra?: Record<string, unknown>) {
    super(code);
  }
}

type ConfigRow = {
  config_id: string;
  tenant_id: string;
  provider: PrivateLinkProvider;
  region: PrivateLinkRegion;
  neon_endpoint: string | null;
  kms_endpoint: string;
  s3_endpoint: string;
  siem_endpoint: string;
  required: boolean;
  status: "active" | "revoked";
  created_at: string | Date;
  updated_at: string | Date;
};

function mapConfig(row: ConfigRow) {
  return {
    configId: row.config_id,
    tenantId: row.tenant_id,
    provider: row.provider,
    region: row.region,
    endpoints: {
      ...(row.neon_endpoint ? { neon: row.neon_endpoint } : {}),
      kms: row.kms_endpoint,
      s3: row.s3_endpoint,
      siem: row.siem_endpoint,
    },
    required: row.required,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function validateEndpoint(name: string, value: unknown, region: string): string {
  if (!isNonEmptyText(value, 500)) throw new PrivateLinkError(422, "endpoint_invalid", { endpoint: name });
  const endpoint = value.trim();
  if (endpoint.startsWith("http://")) throw new PrivateLinkError(422, "tls_only_endpoint_required", { endpoint: name });
  const tokens = endpoint.match(new RegExp(regionTokenPattern.source, "g")) ?? [];
  if (tokens.some((token) => token !== region)) {
    throw new PrivateLinkError(422, "SINGLE_US_REGION_REQUIRED", { endpoint: name });
  }
  return endpoint;
}

function endpointUrl(endpoint: string): string {
  return endpoint.startsWith("https://") || endpoint.startsWith("http://") ? endpoint : `https://${endpoint}`;
}

export function makePrivateLinkOperations(
  pool: Pool,
  readIdentity: ReadIdentity,
  options: PrivateLinkOptions = {},
) {
  const now = options.now ?? (() => new Date());

  async function actor(): Promise<{ tenantId: string; userId: string; orgRole: string } | null> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      return null;
    }
    if (!requireVerifiedIdentity(identity)) return null;
    const context = await provisionContext(pool, identity, now());
    return { tenantId: context.tenantId, userId: context.userId, orgRole: context.orgRole };
  }

  async function requireActor() {
    const context = await actor();
    if (!context) throw new PrivateLinkError(401, "authentication_required");
    return context;
  }

  async function audit(
    tenantId: string,
    actorUserId: string,
    eventType: string,
    details: Record<string, unknown>,
    at: Date,
  ): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)",
        [tenantId, actorUserId],
      );
      await client.query(
        `INSERT INTO patent.enterprise_governance_audit
           (audit_id, tenant_id, actor_user_id, event_type, subject_id, details, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), tenantId, actorUserId, eventType, tenantId, JSON.stringify(details), at.toISOString()],
      );
      await client.query("COMMIT");
    } catch {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
    } finally {
      client.release();
    }
  }

  async function loadConfig(tenantId: string): Promise<ConfigRow | null> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', 'system', true)",
        [tenantId],
      );
      const res = await client.query<ConfigRow>(
        "SELECT * FROM patent.private_link_configs WHERE tenant_id = $1",
        [tenantId],
      );
      await client.query("COMMIT");
      return res.rows[0] ?? null;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function resolveRoute(tenantId: string, service: PrivateLinkService, at: Date): Promise<
    { ok: true; route: PrivateLinkRoute } | { ok: false; response: Response }
  > {
    if (!privateLinkServices.includes(service)) {
      return { ok: false, response: failure(422, "service_invalid") };
    }
    const config = await loadConfig(tenantId);
    if (!config) {
      if (options.requirePrivateLinkByDefault) {
        return { ok: false, response: failure(503, "PRIVATE_LINK_REQUIRED") };
      }
      return {
        ok: true,
        route: { mode: "public", service, endpoint: publicEndpoints[service], region: null, configId: null },
      };
    }
    if (!config.required) {
      return {
        ok: true,
        route: { mode: "public", service, endpoint: publicEndpoints[service], region: null, configId: null },
      };
    }
    const gate = await checkEnterpriseGate(pool, tenantId, "private_link", at);
    if (!gate.allowed) {
      return { ok: false, response: failure(403, gate.errorCode ?? "EVIDENCE_INVALID", { gate }) };
    }
    if (config.status !== "active") {
      return { ok: false, response: failure(503, "PRIVATE_LINK_UNAVAILABLE") };
    }
    const endpoint = service === "neon"
      ? config.neon_endpoint
      : service === "kms"
        ? config.kms_endpoint
        : service === "s3"
          ? config.s3_endpoint
          : config.siem_endpoint;
    if (!endpoint) {
      return { ok: false, response: failure(503, "PRIVATE_LINK_ENDPOINT_UNAVAILABLE", { service }) };
    }
    const tokens = endpoint.match(new RegExp(regionTokenPattern.source, "g")) ?? [];
    if (tokens.some((token) => token !== config.region)) {
      return { ok: false, response: failure(503, "SINGLE_US_REGION_REQUIRED") };
    }
    return {
      ok: true,
      route: {
        mode: "privatelink", service, endpoint, region: config.region, configId: config.config_id,
      },
    };
  }

  function failureResponse(error: unknown, label: string): Response {
    if (error instanceof PrivateLinkError) return failure(error.status, error.code, error.extra);
    const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
    if (message.includes("content_not_allowed")) return failure(422, "content_not_allowed");
    process.stderr.write(`${label}\n`);
    return failure(503, "PrivateLink is temporarily unavailable.");
  }

  async function recordInboundAttempt(
    tenantId: string,
    userId: string,
    details: Record<string, unknown>,
    at: Date,
  ): Promise<void> {
    await withTenantContext(pool, { tenantId, userId, now: at }, async (client) => {
      await client.query(
        `INSERT INTO patent.private_link_inbound_requests
           (request_id, tenant_id, requester_user_id, requested_direction, rejection_code, details, created_at)
         VALUES ($1, $2, $3, 'inbound', 'INBOUND_PRIVATELINK_UNSUPPORTED_V1', $4, $5)`,
        [randomUUID(), tenantId, userId, JSON.stringify(details), at.toISOString()],
      );
    });
    await audit(tenantId, userId, "inbound_privatelink_rejected", details, at);
  }

  return {
    async configurePrivateLink(input: unknown): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!["tenant_owner", "tenant_admin"].includes(caller.orgRole)) {
          return failure(403, "tenant_admin_required");
        }
        const body = isRecord(input) ? input : {};
        const at = now();
        if (body.inbound === true || body.customerInbound === true || body.direction === "inbound" ||
            body.mode === "inbound") {
          await recordInboundAttempt(caller.tenantId, caller.userId, { source: "configure" }, at);
          return failure(422, "INBOUND_PRIVATELINK_UNSUPPORTED_V1");
        }
        const gate = await checkEnterpriseGate(pool, caller.tenantId, "private_link", at);
        if (!gate.allowed) return failure(403, gate.errorCode ?? "EVIDENCE_INVALID", { gate });
        if (!privateLinkProviders.includes(body.provider as PrivateLinkProvider)) {
          return failure(422, "provider_invalid");
        }
        if (!privateLinkRegions.includes(body.region as PrivateLinkRegion)) {
          return failure(422, "us_single_region_required");
        }
        const provider = body.provider as PrivateLinkProvider;
        const region = body.region as PrivateLinkRegion;
        const endpoints = isRecord(body.endpoints) ? body.endpoints : {};
        const kms = validateEndpoint("kms", endpoints.kms, region);
        const s3 = validateEndpoint("s3", endpoints.s3, region);
        const siem = validateEndpoint("siem", endpoints.siem, region);
        if (provider === "render_private_links" && endpoints.neon !== undefined && endpoints.neon !== null) {
          return failure(422, "render_to_aws_endpoints_only");
        }
        const neon = provider === "vercel_secure_compute"
          ? validateEndpoint("neon", endpoints.neon, region)
          : null;
        if (provider === "vercel_secure_compute" && !neon) {
          return failure(422, "neon_endpoint_required");
        }
        const required = body.required === undefined ? true : body.required;
        if (typeof required !== "boolean") return failure(422, "required_invalid");
        const saved = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const res = await client.query<ConfigRow>(
            `INSERT INTO patent.private_link_configs
               (config_id, tenant_id, provider, region, neon_endpoint, kms_endpoint, s3_endpoint,
                siem_endpoint, required, status, created_by_user_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $10, $11, $11)
             ON CONFLICT (tenant_id) DO UPDATE
               SET provider = EXCLUDED.provider, region = EXCLUDED.region,
                   neon_endpoint = EXCLUDED.neon_endpoint, kms_endpoint = EXCLUDED.kms_endpoint,
                   s3_endpoint = EXCLUDED.s3_endpoint, siem_endpoint = EXCLUDED.siem_endpoint,
                   required = EXCLUDED.required, status = 'active', updated_at = EXCLUDED.updated_at
             RETURNING *`,
            [
              randomUUID(), caller.tenantId, provider, region, neon, kms, s3, siem, required,
              caller.userId, at.toISOString(),
            ],
          );
          return res.rows[0];
        });
        await audit(caller.tenantId, caller.userId, "privatelink_configured", {
          provider, region, required, neon: Boolean(neon),
        }, at);
        return reply(mapConfig(saved), 201);
      } catch (error) {
        return failureResponse(error, "web.privatelink_configure_failed");
      }
    },

    async requestInboundPrivateLink(input: unknown): Promise<Response> {
      try {
        const caller = await requireActor();
        const body = isRecord(input) ? input : {};
        const at = now();
        await recordInboundAttempt(caller.tenantId, caller.userId, {
          requestedDirection: typeof body.direction === "string" ? body.direction : "inbound",
          hasRequesterVpc: Boolean(body.vpcId || body.customerVpcId),
        }, at);
        return failure(422, "INBOUND_PRIVATELINK_UNSUPPORTED_V1");
      } catch (error) {
        return failureResponse(error, "web.privatelink_inbound_failed");
      }
    },

    async getPrivateLinkConfig(): Promise<Response> {
      try {
        const caller = await requireActor();
        const config = await loadConfig(caller.tenantId);
        if (!config) return failure(404, "privatelink_not_configured");
        return reply(mapConfig(config), 200);
      } catch (error) {
        return failureResponse(error, "web.privatelink_get_config_failed");
      }
    },

    async getPrivateLinkStatus(): Promise<Response> {
      try {
        const caller = await requireActor();
        const at = now();
        const config = await loadConfig(caller.tenantId);
        const gate = await checkEnterpriseGate(pool, caller.tenantId, "private_link", at);
        const routes: Record<string, PrivateLinkRoute | null> = {};
        for (const service of privateLinkServices) {
          if (service === "neon" && config && !config.neon_endpoint) {
            routes[service] = null;
            continue;
          }
          const resolved = await resolveRoute(caller.tenantId, service, at);
          routes[service] = resolved.ok ? resolved.route : null;
        }
        return reply({
          config: config ? mapConfig(config) : null,
          gate,
          routes,
        }, 200);
      } catch (error) {
        return failureResponse(error, "web.privatelink_status_failed");
      }
    },

    async resolveOutboundRoute(service: string): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!privateLinkServices.includes(service as PrivateLinkService)) {
          return failure(422, "service_invalid");
        }
        const resolved = await resolveRoute(caller.tenantId, service as PrivateLinkService, now());
        if (!resolved.ok) return resolved.response;
        return reply(resolved.route, 200);
      } catch (error) {
        return failureResponse(error, "web.privatelink_resolve_failed");
      }
    },

    async dispatchOutbound(service: string, request: unknown): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!privateLinkServices.includes(service as PrivateLinkService)) {
          return failure(422, "service_invalid");
        }
        const body = isRecord(request) ? request : {};
        const method = typeof body.method === "string" ? body.method.toUpperCase() : "GET";
        const path = typeof body.path === "string" ? body.path : "/";
        const resolved = await resolveRoute(caller.tenantId, service as PrivateLinkService, now());
        if (!resolved.ok) return resolved.response;
        const route = resolved.route;
        const base = endpointUrl(route.endpoint).replace(/\/$/, "");
        const target = `${base}${path.startsWith("/") ? path : `/${path}`}`;
        const headers: Record<string, string> = {
          "x-patent-network": route.mode,
          ...(isRecord(body.headers)
            ? Object.fromEntries(Object.entries(body.headers).filter((entry): entry is [string, string] =>
                typeof entry[1] === "string"))
            : {}),
        };
        const fetchImpl = options.fetch ?? fetch;
        let upstreamStatus = 0;
        try {
          const response = await fetchImpl(target, {
            method,
            headers,
            ...(body.body !== undefined ? { body: typeof body.body === "string" ? body.body : JSON.stringify(body.body) } : {}),
          });
          upstreamStatus = response.status;
        } catch {
          return failure(502, "UPSTREAM_UNAVAILABLE", { mode: route.mode });
        }
        return reply({
          dispatched: true,
          service: route.service,
          mode: route.mode,
          region: route.region,
          configId: route.configId,
          upstreamStatus,
        }, 200);
      } catch (error) {
        return failureResponse(error, "web.privatelink_dispatch_failed");
      }
    },
  };
}
