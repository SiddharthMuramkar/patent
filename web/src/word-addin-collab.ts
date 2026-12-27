import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity } from "./access";
import { withTenantContext } from "./tenancy";
import {
  WORD_ADDIN_LOCK_TTL_MS,
  WORD_ADDIN_MAX_OOXML_BYTES,
  WORD_ADDIN_PRESENCE_TTL_MS,
  createPythonWordEngine,
  isUuid,
  loadBoundSession,
  readWordActorContext,
  requireMatterMembership,
  wordFailure,
  wordReply,
  type BoundSession,
  type ResolutionMap,
  type WordAddinOptions,
  type WordOoxmlEngine,
} from "./word-addin";

export type WordAddinCollabOptions = {
  now?: () => Date;
  engine?: WordOoxmlEngine;
  presenceTtlMs?: number;
  lockTtlMs?: number;
  workerDir?: string;
};

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toBufferPayload(body: Record<string, unknown>): Buffer | null {
  const raw = body.ooxml !== undefined ? body.ooxml : body.ooxmlBase64;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (typeof raw === "string") {
    try {
      return Buffer.from(raw, "base64");
    } catch {
      return null;
    }
  }
  return null;
}

function activeBlockIds(session: BoundSession): Set<string> {
  return new Set(session.baseSpec.blocks.filter((block) => !block.tombstone).map((block) => block.id));
}

function mapAnnotation(row: Record<string, unknown>) {
  return {
    annotationId: row.annotation_id as string,
    revisionId: row.revision_id as string,
    anchorTag: row.anchor_tag as string,
    findingId: (row.finding_id as string | null) ?? null,
    body: row.body as string,
    status: row.status as string,
    source: row.source as string,
    wordCommentId: (row.word_comment_id as string | null) ?? null,
    createdByUserId: row.created_by_user_id as string,
    waiverActionId: (row.waiver_action_id as string | null) ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

const WAIVER_DIRECTIVE = /(^|\s)@waive\b|^\s*WAIVE\b|\bstatus\s*:\s*waived\b/i;
const FINDING_PREFIX = /^\[finding:([0-9a-f-]{36})\]\s*([\s\S]*?)(?:\s*\[(OPEN|RESOLVED|WAIVED)\])?\s*$/i;
const ANNOTATION_PREFIX = /^\[annotation:([0-9a-f-]{36})\]\s*([\s\S]*?)(?:\s*\[(OPEN|RESOLVED|WAIVED)\])?\s*$/i;

export function makeWordAddinCollabOperations(pool: Pool, readIdentity: ReadIdentity, options: WordAddinCollabOptions = {}) {
  const now = options.now ?? (() => new Date());
  const engine = options.engine ?? createPythonWordEngine({ workerDir: options.workerDir });
  const presenceTtlMs = options.presenceTtlMs ?? WORD_ADDIN_PRESENCE_TTL_MS;
  const lockTtlMs = options.lockTtlMs ?? WORD_ADDIN_LOCK_TTL_MS;

  const dbFailure = (label: string): Response => {
    process.stderr.write(`${label}\n`);
    return wordFailure(503, "SERVICE_UNAVAILABLE");
  };

  async function actor() {
    return readWordActorContext(pool, readIdentity, now);
  }

  return {
    async publishPresence(sessionId: string, input: unknown): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(sessionId)) return wordFailure(404, "SESSION_UNAVAILABLE");
      const body = isRecord(input) ? input : {};
      const anchorTag = body.anchorTag === undefined || body.anchorTag === null
        ? null : typeof body.anchorTag === "string" ? body.anchorTag.trim() : "";
      if (anchorTag !== null && !anchorTag) return wordFailure(422, "INVALID_ANCHOR");
      const status = body.status === undefined ? "active" : body.status;
      if (status !== "active" && status !== "idle") return wordFailure(422, "INVALID_PRESENCE_STATUS");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const bound = await loadBoundSession(client, sessionId, context, at);
          if ("denied" in bound) return bound.denied;
          const session = bound.session;
          if (anchorTag !== null && !activeBlockIds(session).has(anchorTag)) {
            return wordFailure(422, "INVALID_ANCHOR");
          }
          const expiresAt = new Date(at.getTime() + presenceTtlMs);
          const existing = await client.query<{ presence_id: string }>(
            "SELECT presence_id FROM patent.word_addin_presence WHERE session_id = $1",
            [sessionId],
          );
          let presenceId: string;
          if (existing.rows[0]) {
            presenceId = existing.rows[0].presence_id;
            const updated = await client.query<Record<string, unknown>>(
              `UPDATE patent.word_addin_presence
                  SET anchor_tag = COALESCE($1, anchor_tag), status = $2, updated_at = $3, expires_at = $4
                WHERE session_id = $5
                RETURNING *`,
              [anchorTag, status, at.toISOString(), expiresAt.toISOString(), sessionId],
            );
            const row = updated.rows[0];
            return wordReply({
              presenceId: row.presence_id,
              sessionId,
              matterId: row.matter_id,
              memberId: row.member_id,
              userId: row.user_id,
              anchorTag: row.anchor_tag,
              status: row.status,
              updatedAt: iso(row.updated_at),
              expiresAt: iso(row.expires_at),
            }, 200);
          }
          presenceId = randomUUID();
          const inserted = await client.query<Record<string, unknown>>(
            `INSERT INTO patent.word_addin_presence
               (presence_id, tenant_id, matter_id, working_copy_id, session_id, member_id,
                user_id, anchor_tag, status, updated_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING *`,
            [
              presenceId, context.tenantId, session.matterId, session.workingCopyId, sessionId,
              session.memberId, session.userId, anchorTag, status, at.toISOString(), expiresAt.toISOString(),
            ],
          );
          const row = inserted.rows[0];
          return wordReply({
            presenceId: row.presence_id,
            sessionId,
            matterId: row.matter_id,
            memberId: row.member_id,
            userId: row.user_id,
            anchorTag: row.anchor_tag,
            status: row.status,
            updatedAt: iso(row.updated_at),
            expiresAt: iso(row.expires_at),
          }, 201);
        });
      } catch {
        return dbFailure("web.word_addin_presence_failed");
      }
    },

    async listPresence(matterId: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(matterId)) return wordFailure(404, "MATTER_NOT_FOUND");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const memberResult = await requireMatterMembership(client, matterId, context, at);
          if ("denied" in memberResult) return memberResult.denied;
          const rows = await client.query<Record<string, unknown>>(
            `SELECT * FROM patent.word_addin_presence
              WHERE matter_id = $1 AND expires_at > $2
                AND NOT patent.ethical_wall_denied(tenant_id, matter_id, user_id)
              ORDER BY updated_at DESC, presence_id`,
            [matterId, at.toISOString()],
          );
          return wordReply(rows.rows.map((row) => ({
            presenceId: row.presence_id,
            sessionId: row.session_id,
            matterId: row.matter_id,
            workingCopyId: row.working_copy_id,
            memberId: row.member_id,
            userId: row.user_id,
            anchorTag: row.anchor_tag,
            status: row.status,
            updatedAt: iso(row.updated_at),
            expiresAt: iso(row.expires_at),
          })), 200);
        });
      } catch {
        return dbFailure("web.word_addin_list_presence_failed");
      }
    },

    async acquireLock(sessionId: string, input: unknown): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(sessionId)) return wordFailure(404, "SESSION_UNAVAILABLE");
      const body = isRecord(input) ? input : {};
      if (typeof body.anchorTag !== "string" || !body.anchorTag.trim()) {
        return wordFailure(422, "INVALID_ANCHOR");
      }
      const anchorTag = body.anchorTag.trim();
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const bound = await loadBoundSession(client, sessionId, context, at);
          if ("denied" in bound) return bound.denied;
          const session = bound.session;
          if (!activeBlockIds(session).has(anchorTag)) return wordFailure(422, "INVALID_ANCHOR");
          const existing = await client.query<Record<string, unknown>>(
            `SELECT lock_id, holder_member_id, holder_session_id, holder_user_id, acquired_at, expires_at
               FROM patent.word_addin_block_locks
              WHERE working_copy_id = $1 AND anchor_tag = $2 AND released_at IS NULL
              FOR UPDATE`,
            [session.workingCopyId, anchorTag],
          );
          const row = existing.rows[0];
          const expiresAt = new Date(at.getTime() + lockTtlMs);
          if (row) {
            const active = new Date(row.expires_at as string | Date).getTime() > at.getTime();
            if (active && row.holder_session_id !== session.sessionId) {
              return wordFailure(409, "BLOCK_LOCKED", {
                anchorTag,
                holderMemberId: row.holder_member_id,
                holderUserId: row.holder_user_id,
                expiresAt: iso(row.expires_at),
              });
            }
            const acquiredAt = active ? new Date(row.acquired_at as string | Date) : at;
            const updated = await client.query<Record<string, unknown>>(
              `UPDATE patent.word_addin_block_locks
                  SET holder_member_id = $1, holder_user_id = $2, holder_session_id = $3,
                      acquired_at = $4, expires_at = $5, released_at = NULL
                WHERE lock_id = $6
                RETURNING *`,
              [
                session.memberId, session.userId, session.sessionId,
                acquiredAt.toISOString(), expiresAt.toISOString(), row.lock_id,
              ],
            );
            const updatedRow = updated.rows[0];
            return wordReply({
              lockId: updatedRow.lock_id,
              anchorTag: updatedRow.anchor_tag,
              workingCopyId: updatedRow.working_copy_id,
              holderMemberId: updatedRow.holder_member_id,
              holderUserId: updatedRow.holder_user_id,
              holderSessionId: updatedRow.holder_session_id,
              acquiredAt: iso(updatedRow.acquired_at),
              expiresAt: iso(updatedRow.expires_at),
              cooperative: true,
            }, 200);
          }
          const lockId = randomUUID();
          const inserted = await client.query<Record<string, unknown>>(
            `INSERT INTO patent.word_addin_block_locks
               (lock_id, tenant_id, matter_id, working_copy_id, anchor_tag, holder_member_id,
                holder_user_id, holder_session_id, acquired_at, expires_at, released_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)
             RETURNING *`,
            [
              lockId, context.tenantId, session.matterId, session.workingCopyId, anchorTag,
              session.memberId, session.userId, session.sessionId,
              at.toISOString(), expiresAt.toISOString(),
            ],
          );
          const insertedRow = inserted.rows[0];
          return wordReply({
            lockId: insertedRow.lock_id,
            anchorTag: insertedRow.anchor_tag,
            workingCopyId: insertedRow.working_copy_id,
            holderMemberId: insertedRow.holder_member_id,
            holderUserId: insertedRow.holder_user_id,
            holderSessionId: insertedRow.holder_session_id,
            acquiredAt: iso(insertedRow.acquired_at),
            expiresAt: iso(insertedRow.expires_at),
            cooperative: true,
          }, 201);
        });
      } catch {
        return dbFailure("web.word_addin_lock_failed");
      }
    },

    async releaseLock(sessionId: string, anchorTag: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(sessionId)) return wordFailure(404, "SESSION_UNAVAILABLE");
      if (typeof anchorTag !== "string" || !anchorTag.trim()) return wordFailure(422, "INVALID_ANCHOR");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const bound = await loadBoundSession(client, sessionId, context, at);
          if ("denied" in bound) return bound.denied;
          const session = bound.session;
          const updated = await client.query(
            `UPDATE patent.word_addin_block_locks
                SET released_at = $1
              WHERE working_copy_id = $2 AND anchor_tag = $3 AND holder_session_id = $4
                AND released_at IS NULL
              RETURNING lock_id`,
            [at.toISOString(), session.workingCopyId, anchorTag.trim(), session.sessionId],
          );
          if (!updated.rows[0]) return wordFailure(404, "LOCK_NOT_FOUND");
          return wordReply({ released: true, anchorTag: anchorTag.trim() }, 200);
        });
      } catch {
        return dbFailure("web.word_addin_unlock_failed");
      }
    },

    async listLocks(matterId: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(matterId)) return wordFailure(404, "MATTER_NOT_FOUND");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const memberResult = await requireMatterMembership(client, matterId, context, at);
          if ("denied" in memberResult) return memberResult.denied;
          const rows = await client.query<Record<string, unknown>>(
            `SELECT * FROM patent.word_addin_block_locks
              WHERE matter_id = $1 AND released_at IS NULL AND expires_at > $2
                AND NOT patent.ethical_wall_denied(tenant_id, matter_id, holder_user_id)
              ORDER BY acquired_at, lock_id`,
            [matterId, at.toISOString()],
          );
          return wordReply(rows.rows.map((row) => ({
            lockId: row.lock_id,
            anchorTag: row.anchor_tag,
            workingCopyId: row.working_copy_id,
            holderMemberId: row.holder_member_id,
            holderUserId: row.holder_user_id,
            holderSessionId: row.holder_session_id,
            acquiredAt: iso(row.acquired_at),
            expiresAt: iso(row.expires_at),
          })), 200);
        });
      } catch {
        return dbFailure("web.word_addin_list_locks_failed");
      }
    },

    async syncComments(sessionId: string, input: unknown): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(sessionId)) return wordFailure(404, "SESSION_UNAVAILABLE");
      const body = isRecord(input) ? input : {};
      const ooxml = toBufferPayload(body);
      if (!ooxml) return wordFailure(422, "OOXML_REQUIRED");
      if (ooxml.length > WORD_ADDIN_MAX_OOXML_BYTES) {
        return wordFailure(413, "PAYLOAD_TOO_LARGE", { byteSize: ooxml.length, limit: WORD_ADDIN_MAX_OOXML_BYTES });
      }
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const bound = await loadBoundSession(client, sessionId, context, at);
          if ("denied" in bound) return bound.denied;
          const session = bound.session;
          const parsed = await engine.parseComments({ ooxml, userId: session.userId });
          if (!parsed.ok) {
            return wordFailure(422, parsed.code ?? "MALFORMED_REVISION_MARKUP", { details: parsed.details ?? {} });
          }
          const ids = activeBlockIds(session);
          for (const comment of parsed.comments) {
            if (WAIVER_DIRECTIVE.test(comment.body)) {
              return wordFailure(422, "WAIVER_GATE_REQUIRED", { wordCommentId: comment.wordCommentId });
            }
            if (!comment.anchorTag || !ids.has(comment.anchorTag)) {
              return wordFailure(422, "INVALID_COMMENT_ANCHOR", { wordCommentId: comment.wordCommentId });
            }
          }
          for (const comment of parsed.comments) {
            const anchorTag = comment.anchorTag as string;
            const rawBody = comment.body.trim();
            const findingMatch = FINDING_PREFIX.exec(rawBody);
            const annotationMatch = ANNOTATION_PREFIX.exec(rawBody);
            const author = comment.author?.trim() || session.userId;
            const wordId = String(comment.wordCommentId).trim().slice(0, 80);
            await client.query(
              `INSERT INTO patent.word_addin_comments
                 (comment_row_id, tenant_id, matter_id, revision_id, working_copy_id, word_comment_id,
                  anchor_tag, author_user_id, body, non_canonical, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10)
               ON CONFLICT (working_copy_id, word_comment_id)
               DO UPDATE SET anchor_tag = EXCLUDED.anchor_tag, author_user_id = EXCLUDED.author_user_id, body = EXCLUDED.body`,
              [
                randomUUID(), context.tenantId, session.matterId, session.baseRevisionId,
                session.workingCopyId, wordId, anchorTag, author, rawBody.slice(0, 4000), at.toISOString(),
              ],
            );
            if (annotationMatch) {
              const annotationId = annotationMatch[1];
              const stripped = annotationMatch[2].trim();
              const existing = await client.query(
                "SELECT annotation_id FROM patent.word_addin_annotations WHERE annotation_id = $1 AND matter_id = $2",
                [annotationId, session.matterId],
              );
              if (existing.rows[0]) {
                await client.query(
                  `UPDATE patent.word_addin_annotations
                      SET body = $1, anchor_tag = $2, updated_at = $3
                    WHERE annotation_id = $4 AND matter_id = $5`,
                  [stripped.slice(0, 4000), anchorTag, at.toISOString(), annotationId, session.matterId],
                );
                continue;
              }
              await client.query(
                `INSERT INTO patent.word_addin_annotations
                   (annotation_id, tenant_id, matter_id, revision_id, anchor_tag, finding_id, body,
                    status, source, word_comment_id, created_by_user_id, waiver_action_id, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, NULL, $6, 'open', 'word', $7, $8, NULL, $9, $9)`,
                [
                  annotationId, context.tenantId, session.matterId, session.baseRevisionId,
                  anchorTag, stripped.slice(0, 4000), wordId, session.userId, at.toISOString(),
                ],
              );
              continue;
            }
            if (findingMatch) {
              const findingId = findingMatch[1];
              const stripped = findingMatch[2].trim();
              const finding = await client.query(
                "SELECT finding_id FROM patent.word_addin_findings WHERE finding_id = $1 AND matter_id = $2",
                [findingId, session.matterId],
              );
              if (!finding.rows[0]) {
                return wordFailure(422, "INVALID_FINDING_REFERENCE", { wordCommentId: comment.wordCommentId });
              }
              const existing = await client.query(
                `SELECT annotation_id FROM patent.word_addin_annotations
                  WHERE matter_id = $1 AND finding_id = $2
                  ORDER BY created_at, annotation_id LIMIT 1`,
                [session.matterId, findingId],
              );
              if (existing.rows[0]) {
                await client.query(
                  `UPDATE patent.word_addin_annotations
                      SET body = $1, anchor_tag = $2, updated_at = $3
                    WHERE annotation_id = $4 AND matter_id = $5`,
                  [stripped.slice(0, 4000), anchorTag, at.toISOString(), existing.rows[0].annotation_id, session.matterId],
                );
              } else {
                await client.query(
                  `INSERT INTO patent.word_addin_annotations
                     (annotation_id, tenant_id, matter_id, revision_id, anchor_tag, finding_id, body,
                      status, source, word_comment_id, created_by_user_id, waiver_action_id, created_at, updated_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', 'word', $8, $9, NULL, $10, $10)`,
                  [
                    randomUUID(), context.tenantId, session.matterId, session.baseRevisionId, anchorTag,
                    findingId, stripped.slice(0, 4000), wordId, session.userId, at.toISOString(),
                  ],
                );
              }
              continue;
            }
            const existing = await client.query(
              `SELECT annotation_id FROM patent.word_addin_annotations
                WHERE matter_id = $1 AND word_comment_id = $2 AND source = 'word'
                ORDER BY created_at, annotation_id LIMIT 1`,
              [session.matterId, wordId],
            );
            if (existing.rows[0]) {
              await client.query(
                `UPDATE patent.word_addin_annotations
                    SET body = $1, anchor_tag = $2, updated_at = $3
                  WHERE annotation_id = $4 AND matter_id = $5`,
                [rawBody.slice(0, 4000), anchorTag, at.toISOString(), existing.rows[0].annotation_id, session.matterId],
              );
            } else {
              await client.query(
                `INSERT INTO patent.word_addin_annotations
                   (annotation_id, tenant_id, matter_id, revision_id, anchor_tag, finding_id, body,
                    status, source, word_comment_id, created_by_user_id, waiver_action_id, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, NULL, $6, 'open', 'word', $7, $8, NULL, $9, $9)`,
                [
                  randomUUID(), context.tenantId, session.matterId, session.baseRevisionId,
                  anchorTag, rawBody.slice(0, 4000), wordId, session.userId, at.toISOString(),
                ],
              );
            }
          }
          const rows = await client.query(
            "SELECT * FROM patent.word_addin_annotations WHERE matter_id = $1 ORDER BY created_at, annotation_id",
            [session.matterId],
          );
          return wordReply({
            synced: parsed.comments.length,
            canonicalAnnotations: rows.rows.map(mapAnnotation),
            verificationTriggered: false,
          }, 200);
        });
      } catch {
        return dbFailure("web.word_addin_comment_sync_failed");
      }
    },
  };
}

export type WordAddinCollabOperations = ReturnType<typeof makeWordAddinCollabOperations>;

// ---------------------------------------------------------------------------
// Offline edit queue + assisted rebase state machine (in-memory, no web storage)
// ---------------------------------------------------------------------------

export type OfflineQueueItem = {
  queueId: string;
  sessionId: string;
  workingCopyId: string;
  baseRevisionId: string;
  commitNonce: string;
  ooxml: Uint8Array;
  resolutionMap?: ResolutionMap;
  queuedAt: string;
  needsRebase?: boolean;
  currentRevisionId?: string | null;
  lastError?: string | null;
};

export type OfflineEditQueue = {
  enqueue(input: {
    sessionId: string;
    workingCopyId: string;
    baseRevisionId: string;
    commitNonce: string;
    ooxml: Uint8Array;
    resolutionMap?: ResolutionMap;
  }): OfflineQueueItem;
  list(): OfflineQueueItem[];
  get(queueId: string): OfflineQueueItem | undefined;
  remove(queueId: string): boolean;
  size(): number;
  markNeedsRebase(queueId: string, currentRevisionId: string | null): void;
  updateResolution(queueId: string, resolutionMap: ResolutionMap): void;
  setLastError(queueId: string, lastError: string | null): void;
};

export function createOfflineEditQueue(options: { now?: () => Date; idFactory?: () => string } = {}): OfflineEditQueue {
  const now = options.now ?? (() => new Date());
  const idFactory = options.idFactory ?? (() => randomUUID());
  const items: OfflineQueueItem[] = [];
  const find = (queueId: string) => items.find((item) => item.queueId === queueId);
  return {
    enqueue(input) {
      const item: OfflineQueueItem = {
        queueId: idFactory(),
        sessionId: input.sessionId,
        workingCopyId: input.workingCopyId,
        baseRevisionId: input.baseRevisionId,
        commitNonce: input.commitNonce,
        // Preserve an independent copy of the local Word file bytes in memory.
        ooxml: Uint8Array.from(input.ooxml),
        ...(input.resolutionMap ? { resolutionMap: input.resolutionMap } : {}),
        queuedAt: now().toISOString(),
        needsRebase: false,
        currentRevisionId: null,
        lastError: null,
      };
      items.push(item);
      return item;
    },
    list() {
      return [...items];
    },
    get(queueId) {
      return find(queueId);
    },
    remove(queueId) {
      const index = items.findIndex((item) => item.queueId === queueId);
      if (index < 0) return false;
      items.splice(index, 1);
      return true;
    },
    size() {
      return items.length;
    },
    markNeedsRebase(queueId, currentRevisionId) {
      const item = find(queueId);
      if (!item) return;
      item.needsRebase = true;
      item.currentRevisionId = currentRevisionId;
    },
    updateResolution(queueId, resolutionMap) {
      const item = find(queueId);
      if (!item) return;
      item.resolutionMap = resolutionMap;
    },
    setLastError(queueId, lastError) {
      const item = find(queueId);
      if (!item) return;
      item.lastError = lastError;
    },
  };
}

export type WordSyncTransportResult = { status: number; body: Record<string, unknown> };

export type WordSyncTransport = {
  sync(sessionId: string, input: {
    commitNonce: string;
    ooxml: Uint8Array;
    baseRevisionId: string;
    resolutionMap?: ResolutionMap;
  }): Promise<WordSyncTransportResult>;
  rebase(sessionId: string, input: {
    commitNonce: string;
    ooxml: Uint8Array;
    baseRevisionId: string;
    resolutionMap?: ResolutionMap;
  }): Promise<WordSyncTransportResult>;
};

export function createOpsWordSyncTransport(ops: {
  sync(sessionId: string, input: unknown): Promise<Response>;
  rebase(sessionId: string, input: unknown): Promise<Response>;
}): WordSyncTransport {
  async function call(run: () => Promise<Response>): Promise<WordSyncTransportResult> {
    const response = await run();
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = await response.json();
      if (isRecord(parsed)) body = parsed;
    } catch {
      body = {};
    }
    return { status: response.status, body };
  }
  return {
    sync(sessionId, input) {
      return call(() => ops.sync(sessionId, input));
    },
    rebase(sessionId, input) {
      return call(() => ops.rebase(sessionId, input));
    },
  };
}

export function assistedRebaseUiState(item: OfflineQueueItem, currentRevisionId?: string | null) {
  return {
    title: "Resolve remote changes",
    message: "Your local Word changes are preserved. Assisted rebase re-anchors them onto the latest server revision before atomic commit.",
    localFilePreserved: true,
    localQueueId: item.queueId,
    localRevisionId: item.baseRevisionId,
    currentRevisionId: currentRevisionId ?? item.currentRevisionId ?? null,
    actions: ["assisted_rebase", "download_local_copy"],
    requiresExplicitResolutionForConflicts: true,
  };
}

export type FlushOfflineResult =
  | { status: "idle"; localPreserved: true }
  | { status: "synced"; synced: Array<{ queueId: string; body: Record<string, unknown> }>; remaining: number; localPreserved: true }
  | { status: "rebase_required"; item: OfflineQueueItem; currentRevisionId: string | null; localPreserved: true; ui: ReturnType<typeof assistedRebaseUiState> }
  | { status: "needs_resolution"; item: OfflineQueueItem; resolutionRequired: Record<string, unknown>; localPreserved: true }
  | { status: "blocked_locked"; item: OfflineQueueItem; lock: Record<string, unknown>; localPreserved: true }
  | { status: "error"; item: OfflineQueueItem; statusCode: number; body: Record<string, unknown>; localPreserved: true };

export async function flushOfflineQueue(input: {
  queue: OfflineEditQueue;
  transport: WordSyncTransport;
}): Promise<FlushOfflineResult> {
  const synced: Array<{ queueId: string; body: Record<string, unknown> }> = [];
  while (input.queue.size() > 0) {
    const item = input.queue.list()[0];
    let result: WordSyncTransportResult;
    try {
      result = await input.transport.sync(item.sessionId, {
        commitNonce: item.commitNonce,
        ooxml: item.ooxml,
        baseRevisionId: item.baseRevisionId,
        ...(item.resolutionMap ? { resolutionMap: item.resolutionMap } : {}),
      });
    } catch {
      input.queue.setLastError(item.queueId, "NETWORK_ERROR");
      return { status: "error", item, statusCode: 0, body: { error: "NETWORK_ERROR" }, localPreserved: true };
    }
    if (result.status >= 200 && result.status < 300 && (result.body.outcome === "SYNCED" || result.body.outcome === "NO_CONTENT_CHANGE")) {
      input.queue.remove(item.queueId);
      synced.push({ queueId: item.queueId, body: result.body });
      continue;
    }
    if (result.status === 409 && result.body.error === "REVISION_STALE") {
      const currentRevisionId = typeof result.body.currentRevisionId === "string" ? result.body.currentRevisionId : null;
      input.queue.markNeedsRebase(item.queueId, currentRevisionId);
      const updated = input.queue.get(item.queueId) ?? item;
      return {
        status: "rebase_required",
        item: updated,
        currentRevisionId,
        localPreserved: true,
        ui: assistedRebaseUiState(updated, currentRevisionId),
      };
    }
    if (result.status === 422 && (result.body.error === "SYNC_NEEDS_RESOLUTION")) {
      return {
        status: "needs_resolution",
        item,
        resolutionRequired: isRecord(result.body.resolutionRequired) ? result.body.resolutionRequired : {},
        localPreserved: true,
      };
    }
    if (result.status === 409 && result.body.error === "BLOCK_LOCKED") {
      return { status: "blocked_locked", item, lock: result.body, localPreserved: true };
    }
    input.queue.setLastError(item.queueId, typeof result.body.error === "string" ? result.body.error : "SYNC_FAILED");
    return { status: "error", item, statusCode: result.status, body: result.body, localPreserved: true };
  }
  return {
    status: synced.length ? "synced" : "idle",
    ...(synced.length ? { synced } : {}),
    remaining: input.queue.size(),
    localPreserved: true,
  } as FlushOfflineResult;
}

export type RebaseOfflineResult =
  | { status: "synced"; body: Record<string, unknown>; item: OfflineQueueItem; localPreserved: true }
  | { status: "rebase_required"; item: OfflineQueueItem; currentRevisionId: string | null; localPreserved: true; ui: ReturnType<typeof assistedRebaseUiState> }
  | { status: "needs_resolution"; item: OfflineQueueItem; conflicts: Array<Record<string, unknown>>; resolutionRequired: Record<string, unknown>; localPreserved: true }
  | { status: "blocked_locked"; item: OfflineQueueItem; lock: Record<string, unknown>; localPreserved: true }
  | { status: "error"; item: OfflineQueueItem; statusCode: number; body: Record<string, unknown>; localPreserved: true };

export async function rebaseOfflineItem(input: {
  queue: OfflineEditQueue;
  queueId: string;
  transport: WordSyncTransport;
  resolutionMap?: ResolutionMap;
}): Promise<RebaseOfflineResult | null> {
  const item = input.queue.get(input.queueId);
  if (!item) return null;
  const resolutionMap = input.resolutionMap ?? item.resolutionMap;
  let result: WordSyncTransportResult;
  try {
    result = await input.transport.rebase(item.sessionId, {
      commitNonce: item.commitNonce,
      ooxml: item.ooxml,
      baseRevisionId: item.baseRevisionId,
      ...(resolutionMap ? { resolutionMap } : {}),
    });
  } catch {
    input.queue.setLastError(item.queueId, "NETWORK_ERROR");
    return { status: "error", item, statusCode: 0, body: { error: "NETWORK_ERROR" }, localPreserved: true };
  }
  if (result.status >= 200 && result.status < 300 && (result.body.outcome === "SYNCED" || result.body.outcome === "NO_CONTENT_CHANGE")) {
    input.queue.remove(item.queueId);
    return { status: "synced", body: result.body, item, localPreserved: true };
  }
  if (result.status === 409 && result.body.error === "REVISION_STALE") {
    const currentRevisionId = typeof result.body.currentRevisionId === "string" ? result.body.currentRevisionId : null;
    input.queue.markNeedsRebase(item.queueId, currentRevisionId);
    const updated = input.queue.get(item.queueId) ?? item;
    return {
      status: "rebase_required",
      item: updated,
      currentRevisionId,
      localPreserved: true,
      ui: assistedRebaseUiState(updated, currentRevisionId),
    };
  }
  if (result.status === 422 && (result.body.error === "SYNC_NEEDS_RESOLUTION" || result.body.error === "REBASE_CONFLICT")) {
    const resolutionRequired = isRecord(result.body.resolutionRequired) ? result.body.resolutionRequired : {};
    const conflicts = Array.isArray(result.body.conflicts)
      ? result.body.conflicts as Array<Record<string, unknown>>
      : Array.isArray((resolutionRequired as Record<string, unknown>).conflicts)
        ? (resolutionRequired as { conflicts: Array<Record<string, unknown>> }).conflicts
        : [];
    return {
      status: "needs_resolution",
      item,
      conflicts,
      resolutionRequired,
      localPreserved: true,
    };
  }
  if (result.status === 409 && result.body.error === "BLOCK_LOCKED") {
    return { status: "blocked_locked", item, lock: result.body, localPreserved: true };
  }
  input.queue.setLastError(item.queueId, typeof result.body.error === "string" ? result.body.error : "REBASE_FAILED");
  return { status: "error", item, statusCode: result.status, body: result.body, localPreserved: true };
}

export function buildConflictResolutionMap(
  choices: Record<string, "local" | "remote">,
): ResolutionMap {
  const conflicts: Record<string, { accept: "local" | "remote" }> = {};
  for (const [anchorTag, accept] of Object.entries(choices)) {
    if (accept === "local" || accept === "remote") conflicts[anchorTag] = { accept };
  }
  return { conflicts };
}
