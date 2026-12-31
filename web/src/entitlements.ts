import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { OrgRole, ReadIdentity, UserIdentity } from "./access";
import {
  isUuid,
  provisionContext,
  recordAudit,
  withTenantContext,
  type TenantContext,
  type TenantKind,
} from "./tenancy";

export const plans = ["solo_trial", "solo_payg", "firm_pilot", "firm_enterprise"] as const;
export type PlanName = (typeof plans)[number];

export const usageKinds = [
  "matter_credit", "search_credit", "heavy_enabled", "sso_enabled", "guest_seat",
  "top_up", "llm_request", "adjustment",
] as const;
export type UsageKind = (typeof usageKinds)[number];

export type BillingConfig = {
  plan: PlanName;
  configVersion: string;
  displayName: string;
  matterCredits: number;
  heavyEnabled: boolean;
  searchCredits: number;
  ssoEnabled: boolean;
  guestSeatFeeUsd: number;
  pricePerMatterUsd: number;
};

export type EntitlementErrorCode =
  | "unauthenticated"
  | "forbidden"
  | "invalid_input"
  | "plan_invalid"
  | "config_not_found"
  | "entitlement_missing"
  | "matter_not_found";

export class EntitlementError extends Error {
  constructor(public readonly code: EntitlementErrorCode, message = code) {
    super(message);
    this.name = "EntitlementError";
  }
}

type Actor = {
  tenantId: string;
  tenantKind: TenantKind;
  userId: string;
  orgRole: OrgRole;
  personalOwnerUserId: string | null;
};

type EntitlementRow = {
  entitlement_id: string;
  tenant_id: string;
  plan: PlanName;
  config_version: string;
  status: "active" | "cancelled";
  started_at: Date;
  ended_at: Date | null;
  overrides: Record<string, unknown>;
};

type LedgerRow = {
  entry_id: string;
  tenant_id: string;
  matter_id: string | null;
  user_id: string | null;
  kind: UsageKind;
  plan: PlanName | null;
  config_version: string | null;
  quantity: string | number;
  unit: string;
  cost_usd: string | number;
  metadata: Record<string, unknown>;
  occurred_at: Date;
  idempotency_key: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function requireVerified(identity: UserIdentity | null): UserIdentity & { id: string } {
  if (!identity) throw new EntitlementError("unauthenticated");
  if (identity.emailVerified !== true || typeof identity.id !== "string" || identity.id.trim().length === 0) {
    throw new EntitlementError("forbidden");
  }
  return identity as UserIdentity & { id: string };
}

function isPlan(value: unknown): value is PlanName {
  return typeof value === "string" && (plans as readonly string[]).includes(value);
}

function num(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return 0;
}

function parseConfig(plan: PlanName, version: string, raw: Record<string, unknown>): BillingConfig {
  return {
    plan,
    configVersion: version,
    displayName: typeof raw.displayName === "string" ? raw.displayName : plan,
    matterCredits: num(raw.matterCredits),
    heavyEnabled: raw.heavyEnabled === true,
    searchCredits: num(raw.searchCredits),
    ssoEnabled: raw.ssoEnabled === true,
    guestSeatFeeUsd: num(raw.guestSeatFeeUsd),
    pricePerMatterUsd: num(raw.pricePerMatterUsd),
  };
}

function effectiveConfig(config: BillingConfig, overrides: Record<string, unknown>): BillingConfig {
  return {
    ...config,
    matterCredits: typeof overrides.matterCredits === "number" && Number.isFinite(overrides.matterCredits)
      ? overrides.matterCredits : config.matterCredits,
    searchCredits: typeof overrides.searchCredits === "number" && Number.isFinite(overrides.searchCredits)
      ? overrides.searchCredits : config.searchCredits,
    heavyEnabled: typeof overrides.heavyEnabled === "boolean" ? overrides.heavyEnabled : config.heavyEnabled,
    ssoEnabled: typeof overrides.ssoEnabled === "boolean" ? overrides.ssoEnabled : config.ssoEnabled,
    guestSeatFeeUsd: config.guestSeatFeeUsd,
  };
}

export function makeEntitlementOperations(pool: Pool, readIdentity: ReadIdentity, options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date());

  async function actor(): Promise<Actor> {
    const identity = requireVerified(await readIdentity().catch(() => null));
    const context: TenantContext = await provisionContext(pool, identity, now());
    return {
      tenantId: context.tenantId,
      tenantKind: context.tenantKind,
      userId: context.userId,
      orgRole: context.orgRole,
      personalOwnerUserId: context.personalOwnerUserId,
    };
  }

  function canManage(current: Actor): boolean {
    if (current.tenantKind === "personal") return current.personalOwnerUserId === current.userId;
    return current.orgRole === "tenant_owner" || current.orgRole === "tenant_admin";
  }

  async function runAs<T>(current: Actor, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return withTenantContext(pool, { tenantId: current.tenantId, userId: current.userId, now: now() }, fn);
  }

  async function loadConfig(
    client: PoolClient,
    plan: PlanName,
    at: Date,
    version?: string,
  ): Promise<BillingConfig> {
    let row: { config: Record<string, unknown>; version: string } | undefined;
    if (version !== undefined) {
      const res = await client.query<{ config: Record<string, unknown>; version: string }>(
        "SELECT config, version FROM patent.billing_configs WHERE plan = $1 AND version = $2 AND active",
        [plan, version],
      );
      row = res.rows[0];
    } else {
      const res = await client.query<{ config: Record<string, unknown>; version: string }>(
        `SELECT config, version FROM patent.billing_configs
          WHERE plan = $1 AND active AND effective_at <= $2
          ORDER BY effective_at DESC, version DESC LIMIT 1`,
        [plan, at.toISOString()],
      );
      row = res.rows[0];
    }
    if (!row) throw new EntitlementError("config_not_found");
    return parseConfig(plan, row.version, row.config);
  }

  async function loadActiveEntitlement(client: PoolClient, current: Actor): Promise<EntitlementRow & { config: BillingConfig }> {
    const res = await client.query<EntitlementRow>(
      "SELECT * FROM patent.tenant_entitlements WHERE tenant_id = $1 AND status = 'active' FOR UPDATE",
      [current.tenantId],
    );
    const row = res.rows[0];
    if (!row) throw new EntitlementError("entitlement_missing");
    const base = await loadConfig(client, row.plan, now(), row.config_version);
    return { ...row, config: effectiveConfig(base, row.overrides) };
  }

  async function ledgerUsage(
    client: PoolClient,
    entitlement: EntitlementRow,
  ): Promise<{
    matterCredits: number;
    searchCredits: number;
    heavyEnabled: number;
    ssoEnabled: number;
    guestSeats: number;
    topUpMatterCredits: number;
    topUpSearchCredits: number;
    rows: LedgerRow[];
  }> {
    const res = await client.query<LedgerRow>(
      `SELECT * FROM patent.usage_ledger
        WHERE tenant_id = $1 AND occurred_at >= $2
          AND (plan IS NULL OR plan = $3)
        ORDER BY occurred_at, entry_id`,
      [entitlement.tenant_id, entitlement.started_at.toISOString(), entitlement.plan],
    );
    const totals = {
      matterCredits: 0, searchCredits: 0, heavyEnabled: 0, ssoEnabled: 0, guestSeats: 0,
      topUpMatterCredits: 0, topUpSearchCredits: 0, rows: res.rows,
    };
    for (const row of res.rows) {
      const qty = num(row.quantity);
      if (row.kind === "matter_credit") totals.matterCredits += qty;
      else if (row.kind === "search_credit") totals.searchCredits += qty;
      else if (row.kind === "heavy_enabled") totals.heavyEnabled += qty;
      else if (row.kind === "sso_enabled") totals.ssoEnabled += qty;
      else if (row.kind === "guest_seat") totals.guestSeats += qty;
      else if (row.kind === "top_up") {
        const resource = row.metadata?.resource;
        if (resource === "matter_credits") totals.topUpMatterCredits += qty;
        if (resource === "search_credits") totals.topUpSearchCredits += qty;
      }
    }
    return totals;
  }

  function summaryFor(
    entitlement: EntitlementRow & { config: BillingConfig },
    usage: Awaited<ReturnType<typeof ledgerUsage>>,
  ) {
    const matterLimit = entitlement.config.matterCredits + usage.topUpMatterCredits;
    const searchLimit = entitlement.config.searchCredits + usage.topUpSearchCredits;
    return {
      entitlementId: entitlement.entitlement_id,
      tenantId: entitlement.tenant_id,
      plan: entitlement.plan,
      configVersion: entitlement.config_version,
      startedAt: iso(entitlement.started_at),
      limits: {
        matterCredits: matterLimit,
        searchCredits: searchLimit,
        heavyEnabled: entitlement.config.heavyEnabled,
        ssoEnabled: entitlement.config.ssoEnabled,
        guestSeatFeeUsd: entitlement.config.guestSeatFeeUsd,
        pricePerMatterUsd: entitlement.config.pricePerMatterUsd,
      },
      usage: {
        matterCredits: usage.matterCredits,
        searchCredits: usage.searchCredits,
        heavyEnabled: usage.heavyEnabled,
        ssoEnabled: usage.ssoEnabled,
        guestSeats: usage.guestSeats,
      },
      remaining: {
        matterCredits: Math.max(0, matterLimit - usage.matterCredits),
        searchCredits: Math.max(0, searchLimit - usage.searchCredits),
      },
      overrides: entitlement.overrides,
    };
  }

  const operations = {
    async billingConfigs(): Promise<Array<BillingConfig & { effectiveAt: string; active: boolean }>> {
      const current = await actor();
      return runAs(current, async (client) => {
        const res = await client.query<{
          plan: PlanName;
          version: string;
          config: Record<string, unknown>;
          effective_at: Date;
          active: boolean;
        }>("SELECT plan, version, config, effective_at, active FROM patent.billing_configs ORDER BY plan, effective_at, version");
        return res.rows.map((row) => ({
          ...parseConfig(row.plan, row.version, row.config),
          effectiveAt: iso(row.effective_at),
          active: row.active,
        }));
      });
    },

    async assignPlan(input: {
      plan: string;
      configVersion?: string;
      overrides?: Record<string, unknown>;
      idempotencyKey?: string;
    }): Promise<{
      entitlementId: string;
      tenantId: string;
      plan: PlanName;
      configVersion: string;
      config: BillingConfig;
      startedAt: string;
    }> {
      if (!isPlan(input.plan)) throw new EntitlementError("plan_invalid");
      const plan = input.plan;
      if (input.configVersion !== undefined && (typeof input.configVersion !== "string" || input.configVersion.trim() === "")) {
        throw new EntitlementError("invalid_input");
      }
      if (input.overrides !== undefined && !isRecord(input.overrides)) throw new EntitlementError("invalid_input");
      const at = now();
      const current = await actor();
      if (!canManage(current)) throw new EntitlementError("forbidden");
      return runAs(current, async (client) => {
        const config = await loadConfig(client, plan, at, input.configVersion);
        const existing = await client.query<EntitlementRow>(
          "SELECT * FROM patent.tenant_entitlements WHERE tenant_id = $1 AND status = 'active' FOR UPDATE",
          [current.tenantId],
        );
        if (existing.rows[0]) {
          if (existing.rows[0].plan === plan && existing.rows[0].config_version === config.configVersion &&
              JSON.stringify(existing.rows[0].overrides) === JSON.stringify(input.overrides ?? {})) {
            return {
              entitlementId: existing.rows[0].entitlement_id,
              tenantId: current.tenantId,
              plan,
              configVersion: config.configVersion,
              config,
              startedAt: iso(existing.rows[0].started_at),
            };
          }
          await client.query(
            "UPDATE patent.tenant_entitlements SET status = 'cancelled', ended_at = $1, updated_at = $1 WHERE entitlement_id = $2",
            [at.toISOString(), existing.rows[0].entitlement_id],
          );
        }
        const entitlementId = randomUUID();
        await client.query(
          `INSERT INTO patent.tenant_entitlements
             (entitlement_id, tenant_id, plan, config_version, status, started_at, overrides, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'active', $5, $6, $5, $5)`,
          [
            entitlementId, current.tenantId, plan, config.configVersion, at.toISOString(),
            JSON.stringify(input.overrides ?? {}),
          ],
        );
        await recordAudit(client, {
          tenantId: current.tenantId,
          actorUserId: current.userId,
          eventType: "plan_entitlement_assigned",
          subjectId: entitlementId,
          details: { plan, configVersion: config.configVersion },
          createdAt: at,
        });
        return {
          entitlementId,
          tenantId: current.tenantId,
          plan,
          configVersion: config.configVersion,
          config,
          startedAt: at.toISOString(),
        };
      });
    },

    async getEntitlement(): Promise<ReturnType<typeof summaryFor> | null> {
      const current = await actor();
      return runAs(current, async (client) => {
        const res = await client.query<EntitlementRow>(
          "SELECT * FROM patent.tenant_entitlements WHERE tenant_id = $1 AND status = 'active' FOR UPDATE",
          [current.tenantId],
        );
        const row = res.rows[0];
        if (!row) return null;
        const base = await loadConfig(client, row.plan, now(), row.config_version);
        const entitlement = { ...row, config: effectiveConfig(base, row.overrides) };
        const usage = await ledgerUsage(client, row);
        return summaryFor(entitlement, usage);
      });
    },

    async consume(input: {
      kind: UsageKind | "guest_seat";
      quantity?: number;
      matterId?: string;
      idempotencyKey?: string;
      metadata?: Record<string, unknown>;
    }): Promise<{
      allowed: boolean;
      code?: string;
      status?: number;
      plan: PlanName;
      configVersion: string;
      quantity: number;
      ledgerEntryId: string | null;
      remaining: { matterCredits: number; searchCredits: number };
      limits: ReturnType<typeof summaryFor>["limits"];
      usage: ReturnType<typeof summaryFor>["usage"];
      idempotent: boolean;
      guestSeatFeeUsd: number;
    }> {
      if (!usageKinds.includes(input.kind as UsageKind)) throw new EntitlementError("invalid_input");
      const quantity = input.quantity === undefined ? 1 : input.quantity;
      if (!Number.isFinite(quantity) || quantity <= 0) throw new EntitlementError("invalid_input");
      if (input.matterId !== undefined && !isUuid(input.matterId)) throw new EntitlementError("invalid_input");
      if (input.metadata !== undefined && !isRecord(input.metadata)) throw new EntitlementError("invalid_input");
      const at = now();
      const current = await actor();
      return runAs(current, async (client) => {
        if (input.matterId !== undefined) {
          const matter = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [input.matterId]);
          if (!matter.rows[0]) throw new EntitlementError("matter_not_found");
        }
        const entitlement = await loadActiveEntitlement(client, current);
        const usage = await ledgerUsage(client, entitlement);
        const before = summaryFor(entitlement, usage);

        if (input.idempotencyKey) {
          const existing = await client.query<LedgerRow>(
            "SELECT * FROM patent.usage_ledger WHERE tenant_id = $1 AND idempotency_key = $2",
            [current.tenantId, input.idempotencyKey],
          );
          if (existing.rows[0]) {
            return {
              allowed: true,
              plan: entitlement.plan,
              configVersion: entitlement.config_version,
              quantity: num(existing.rows[0].quantity),
              ledgerEntryId: existing.rows[0].entry_id,
              remaining: before.remaining,
              limits: before.limits,
              usage: before.usage,
              idempotent: true,
              guestSeatFeeUsd: entitlement.config.guestSeatFeeUsd,
            };
          }
        }

        let allowed = true;
        let code: string | undefined;
        const ledgerKind = input.kind;
        let recordedQuantity = quantity;
        if (input.kind === "matter_credit") {
          if (!input.matterId) throw new EntitlementError("invalid_input");
          const already = await client.query<{ entry_id: string }>(
            `SELECT entry_id FROM patent.usage_ledger
              WHERE tenant_id = $1 AND kind = 'matter_credit' AND matter_id = $2
                AND occurred_at >= $3 LIMIT 1`,
            [current.tenantId, input.matterId, entitlement.started_at.toISOString()],
          );
          if (already.rows[0]) {
            return {
              allowed: true,
              plan: entitlement.plan,
              configVersion: entitlement.config_version,
              quantity: 0,
              ledgerEntryId: already.rows[0].entry_id,
              remaining: before.remaining,
              limits: before.limits,
              usage: before.usage,
              idempotent: true,
              guestSeatFeeUsd: entitlement.config.guestSeatFeeUsd,
            };
          }
          if (before.remaining.matterCredits < quantity) {
            allowed = false;
            code = "matter_credits_exhausted";
          }
        } else if (input.kind === "search_credit") {
          if (before.remaining.searchCredits < quantity) {
            allowed = false;
            code = "search_credits_exhausted";
          }
        } else if (input.kind === "heavy_enabled") {
          if (!entitlement.config.heavyEnabled) {
            allowed = false;
            code = "heavy_not_enabled";
          }
        } else if (input.kind === "sso_enabled") {
          if (!entitlement.config.ssoEnabled) {
            allowed = false;
            code = "sso_not_enabled";
          }
        } else if (input.kind === "guest_seat") {
          // Guest seats never consume Matter Credits and never incur a seat fee.
          recordedQuantity = quantity;
        } else if (input.kind === "top_up" || input.kind === "llm_request" || input.kind === "adjustment") {
          throw new EntitlementError("invalid_input");
        }

        if (!allowed) {
          return {
            allowed: false,
            code,
            status: 402,
            plan: entitlement.plan,
            configVersion: entitlement.config_version,
            quantity: 0,
            ledgerEntryId: null,
            remaining: before.remaining,
            limits: before.limits,
            usage: before.usage,
            idempotent: false,
            guestSeatFeeUsd: entitlement.config.guestSeatFeeUsd,
          };
        }

        const entryId = randomUUID();
        await client.query(
          `INSERT INTO patent.usage_ledger
             (entry_id, tenant_id, matter_id, user_id, kind, plan, config_version, quantity, unit,
              cost_usd, metadata, occurred_at, idempotency_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            entryId, current.tenantId, input.matterId ?? null, current.userId, ledgerKind,
            entitlement.plan, entitlement.config_version, recordedQuantity,
            `${ledgerKind}_count`, 0,
            JSON.stringify(input.metadata ?? {}), at.toISOString(),
            input.idempotencyKey ?? null,
          ],
        );
        const afterUsage = await ledgerUsage(client, entitlement);
        const after = summaryFor(entitlement, afterUsage);
        return {
          allowed: true,
          plan: entitlement.plan,
          configVersion: entitlement.config_version,
          quantity: recordedQuantity,
          ledgerEntryId: entryId,
          remaining: after.remaining,
          limits: after.limits,
          usage: after.usage,
          idempotent: false,
          guestSeatFeeUsd: entitlement.config.guestSeatFeeUsd,
        };
      });
    },

    async meterGuestSeat(input: { guestUserId: string; matterId?: string; idempotencyKey?: string }): Promise<{
      allowed: true;
      guestUserId: string;
      seatFeeUsd: number;
      charged: false;
      ledgerEntryId: string;
      remaining: { matterCredits: number; searchCredits: number };
    }> {
      if (typeof input.guestUserId !== "string" || input.guestUserId.trim().length === 0) {
        throw new EntitlementError("invalid_input");
      }
      const result = await operations.consume({
        kind: "guest_seat",
        quantity: 1,
        matterId: input.matterId,
        idempotencyKey: input.idempotencyKey,
        metadata: { guestUserId: input.guestUserId.trim(), seatFeeUsd: 0 },
      });
      return {
        allowed: true,
        guestUserId: input.guestUserId.trim(),
        seatFeeUsd: 0,
        charged: false,
        ledgerEntryId: result.ledgerEntryId ?? "",
        remaining: result.remaining,
      };
    },

    async recordTopUp(input: {
      resource: "matter_credits" | "search_credits" | "gateway_lean" | "gateway_heavy" | "gateway_stage";
      amount: number;
      unit?: string;
      costUsd?: number;
      reason: string;
      tier?: "lean" | "heavy";
      stage?: string;
      matterId?: string;
      idempotencyKey?: string;
    }): Promise<{
      entryId: string;
      resource: string;
      amount: number;
      occurredAt: string;
      plan: PlanName;
      configVersion: string;
    }> {
      if (!["matter_credits", "search_credits", "gateway_lean", "gateway_heavy", "gateway_stage"].includes(input.resource)) {
        throw new EntitlementError("invalid_input");
      }
      if (!Number.isFinite(input.amount) || input.amount <= 0) throw new EntitlementError("invalid_input");
      if (typeof input.reason !== "string" || input.reason.trim().length === 0 || input.reason.trim().length > 1000) {
        throw new EntitlementError("invalid_input");
      }
      if (input.matterId !== undefined && !isUuid(input.matterId)) throw new EntitlementError("invalid_input");
      const at = now();
      const current = await actor();
      if (!canManage(current)) throw new EntitlementError("forbidden");
      return runAs(current, async (client) => {
        if (input.matterId) {
          const matter = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [input.matterId]);
          if (!matter.rows[0]) throw new EntitlementError("matter_not_found");
        }
        const entitlement = await loadActiveEntitlement(client, current);
        if (input.idempotencyKey) {
          const existing = await client.query<LedgerRow>(
            "SELECT * FROM patent.usage_ledger WHERE tenant_id = $1 AND idempotency_key = $2",
            [current.tenantId, input.idempotencyKey],
          );
          if (existing.rows[0]) {
            return {
              entryId: existing.rows[0].entry_id,
              resource: input.resource,
              amount: num(existing.rows[0].quantity),
              occurredAt: iso(existing.rows[0].occurred_at),
              plan: entitlement.plan,
              configVersion: entitlement.config_version,
            };
          }
        }
        const entryId = randomUUID();
        const costUsd = input.costUsd === undefined ? 0 : input.costUsd;
        if (!Number.isFinite(costUsd) || costUsd < 0) throw new EntitlementError("invalid_input");
        await client.query(
          `INSERT INTO patent.usage_ledger
             (entry_id, tenant_id, matter_id, user_id, kind, plan, config_version, quantity, unit,
              cost_usd, metadata, occurred_at, idempotency_key)
           VALUES ($1, $2, $3, $4, 'top_up', $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            entryId, current.tenantId, input.matterId ?? null, current.userId, entitlement.plan,
            entitlement.config_version, input.amount, input.unit ?? (input.resource.startsWith("gateway") ? "usd" : "credit"),
            costUsd,
            JSON.stringify({
              resource: input.resource,
              reason: input.reason.trim(),
              tier: input.tier ?? null,
              stage: input.stage ?? null,
              matterId: input.matterId ?? null,
            }),
            at.toISOString(), input.idempotencyKey ?? null,
          ],
        );
        await recordAudit(client, {
          tenantId: current.tenantId,
          matterId: input.matterId ?? null,
          actorUserId: current.userId,
          eventType: "entitlement_top_up_recorded",
          subjectId: entryId,
          reason: input.reason.trim(),
          details: {
            resource: input.resource,
            amount: input.amount,
            tier: input.tier ?? null,
            stage: input.stage ?? null,
            costUsd,
          },
          createdAt: at,
        });
        return {
          entryId,
          resource: input.resource,
          amount: input.amount,
          occurredAt: at.toISOString(),
          plan: entitlement.plan,
          configVersion: entitlement.config_version,
        };
      });
    },

    async listLedger(limit = 100): Promise<Array<{
      entryId: string;
      matterId: string | null;
      userId: string | null;
      kind: UsageKind;
      plan: PlanName | null;
      configVersion: string | null;
      quantity: number;
      unit: string;
      costUsd: number;
      metadata: Record<string, unknown>;
      occurredAt: string;
      idempotencyKey: string | null;
    }>> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new EntitlementError("invalid_input");
      const current = await actor();
      return runAs(current, async (client) => {
        const res = await client.query<LedgerRow>(
          "SELECT * FROM patent.usage_ledger WHERE tenant_id = $1 ORDER BY occurred_at, entry_id LIMIT $2",
          [current.tenantId, limit],
        );
        return res.rows.map((row) => ({
          entryId: row.entry_id,
          matterId: row.matter_id,
          userId: row.user_id,
          kind: row.kind,
          plan: row.plan,
          configVersion: row.config_version,
          quantity: num(row.quantity),
          unit: row.unit,
          costUsd: num(row.cost_usd),
          metadata: row.metadata,
          occurredAt: iso(row.occurred_at),
          idempotencyKey: row.idempotency_key,
        }));
      });
    },
  };

  return operations;
}

export type EntitlementOperations = ReturnType<typeof makeEntitlementOperations>;
