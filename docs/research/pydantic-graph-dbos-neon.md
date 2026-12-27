# Verify Pydantic AI + pydantic-graph + DBOSDurability persistent worker and HITL resume on Neon

## Executive Answer

The target architecture — **Vercel HTTP routes + persistent lightweight Python DBOS worker + Pydantic AI `DBOSDurability` + `VercelProvider` + Neon Postgres Scale** — is well supported by official primary docs, provided three design boundaries are enforced:

1. **Use `DBOSDurability` (not deprecated `DBOSAgent`) with exit-and-new-workflow HITL resume (`Conversation` + `DeferredToolRequests` / `DeferredToolResults`), and do not rely on `pydantic_graph.persistence` (removed in V2).** `pydantic-graph` V2 retains `BaseNode`/`GraphRunContext`/`End` alongside `GraphBuilder`, but neither API snapshots graph state across pauses; DBOS workflows plus stored `Conversation` (or app-level graph state) must own multi-week pause/resume. Ending the `@DBOS.workflow` on `DeferredToolRequests`, persisting `result.conversation`, and starting a **new** `@DBOS.workflow` upon human approval avoids `PENDING` workflow stranding across code deploys (`application_version` hash mismatches) and avoids DBOS's unsupported 3-param `HandleDeferredToolCalls` resume-token path (cited as Pydantic AI issue `#13200`).
2. **Pair thin Vercel routes (calling a worker API or `DBOSClient`) with a persistent Python DBOS worker rather than running DBOS inside scale-to-zero Vercel Functions, and do not adopt `vercel-workflow` Python SDK (beta) for Pydantic AI yet.** Running `DBOS.launch()` inside Vercel Functions conflicts with `sys_db_pool_size` (default 20, FAQ min 5), background polling/`LISTEN` threads, Vercel's max duration caps (300s default; 800s Pro/Enterprise max; 1800s beta), 1-minute cron granularity, serverless container-suspension timer freezes that leak connections, and PgBouncer transaction-mode incompatibility. Meanwhile, `vercel-workflow` (`0.13.6`, **beta**) has no Pydantic AI durability capability, pins a Python runtime spec version `< 8` (blocking sealed logs and `experimental_force` hook takeover), requires `VERCEL_DEPLOYMENT_ID` on Vercel, caps `minRetention` at 30 days on Vercel World, and has no native Python Postgres World (`@workflow/world-postgres` is Node/TS + `graphile-worker`).
3. **Separate Neon Postgres connection strings and roles.** DBOS requires a **direct (non-`-pooler`) or PgBouncer session-mode** connection string (`DBOS_SYSTEM_DATABASE_URL`) pointing at an isolated schema (`dbos`, migrated out-of-band via `DBOS.migrate(..., application_role=...)` with `run_migrations=False` on workers). Multi-tenant app tables with Postgres RLS belong behind Neon's `-pooler` (PgBouncer `pool_mode=transaction`) using a separate least-privilege role **without `BYPASSRLS`** and wrapping every query in an explicit transaction (`BEGIN ... COMMIT`) with `SET LOCAL` or parameterized `set_config(..., true)`. Under Neon Scale HIPAA `pgaudit` (`pgaudit.log_parameter = 'off'`, `pgaudit.log = 'all, -misc'`, `pgaudit.log_statement = 'on'`), literal `SET LOCAL ... = 'value'` still logs raw SQL text, whereas bound `$1` parameters in `set_config(...)` are redacted (`<not logged>`), and PHI must never appear in DBOS workflow names, step names, attributes, or IDs.

---

## Verified Findings

### 1. Pydantic AI `VercelProvider`, `pydantic-graph` V2, `DBOSDurability`, and Multi-Week HITL Resume

#### 1.1 `VercelProvider` and Vercel AI Gateway
- **Class & shorthand:** `pydantic_ai.providers.vercel.VercelProvider` subclasses `_OpenAISDKProvider` and targets Vercel AI Gateway at default `base_url = 'https://ai-gateway.vercel.sh/v1'` ([vercel.py source](https://raw.githubusercontent.com/pydantic/pydantic-ai/main/pydantic_ai_slim/pydantic_ai/providers/vercel.py), [compatible APIs docs](https://pydantic.dev/docs/ai/models/compatible-apis/index.md)).
  - Shorthand string: `Agent('vercel:anthropic/claude-sonnet-4-5')` (or explicit `OpenAIChatModel('anthropic/claude-sonnet-4-5', provider=VercelProvider(api_key=...))`).
  - Constructor signature (`vercel.py`): `VercelProvider(*, api_key: str | SecretStr | None = None, base_url: str | None = None, openai_client: AsyncOpenAI | None = None, http_client: _OpenAIHTTPClient | None = None)`.
  - Credential lookup order: explicit `api_key` argument, else `credential_env_vars = ('VERCEL_AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN')`.
- **Live Vercel AI Gateway catalog metadata** (`get_ai_gateway_model` MCP): Both `anthropic/claude-sonnet-4.5` (with dot; live Bedrock endpoint: 1,000,000 context, 64,000 max completion tokens, `has_zdr: true`, `has_audited_zdr: true`, `has_no_training: true`) and `anthropic/claude-sonnet-4-5` (with hyphen) resolve in the gateway catalog, as does `openai/gpt-5` (400,000 context, 128,000 max completion tokens, `has_zdr: true`, `has_audited_zdr: true`, `has_no_training: true`).
- **Off-Vercel worker implication:** `VERCEL_OIDC_TOKEN` is injected automatically inside Vercel Deployments/Functions ([Vercel World docs](https://workflow-sdk.dev/worlds/vercel.md)), not in external persistent workers. An off-Vercel Python DBOS worker must authenticate with `VERCEL_AI_GATEWAY_API_KEY`.

#### 1.2 `pydantic-graph` V2 (`BaseNode`, `GraphRunContext`, `End`, `GraphBuilder`) & Persistence Removal
- **Class-based graph API (`pydantic_graph.basenode`):** Retained in V2 ([`basenode` API docs](https://pydantic.dev/docs/ai/api/pydantic_graph/basenode/index.md)):
  - `GraphRunContext(Generic[StateT, DepsT])`: exposes `ctx.state: StateT` and `ctx.deps: DepsT`.
  - `BaseNode(ABC, Generic[StateT, DepsT, NodeRunEndT])`: requires `@abstractmethod async def run(self, ctx: GraphRunContext[StateT, DepsT]) -> BaseNode[StateT, DepsT, Any] | End[NodeRunEndT]`, plus `@classmethod def get_node_id(cls) -> str`. Return type annotations are inspected at runtime to enforce valid transitions.
  - `End(Generic[RunEndT])`: holds `data: RunEndT` to end the graph.
- **Graph Builder API (`pydantic_graph` V2):** `GraphBuilder` moved from `pydantic_graph.beta.GraphBuilder` to top-level `from pydantic_graph import GraphBuilder`, providing `StepContext`, `@g.step`, `g.edge_from(...)`, `.map()`, `.join(...)`, `g.build()`, `graph.run(...)`, `graph.iter(...)`, and `graph.render()` ([builder docs](https://pydantic.dev/docs/ai/graph/builder/index.md), [migration map](https://pydantic.dev/docs/ai/overview/migration/index.md)). Both `BaseNode` and `GraphBuilder` APIs remain supported and interoperable.
- **CRITICAL: `pydantic_graph.persistence` was REMOVED in V2.** Official docs state: *"Neither the graph builder API nor the original Graph API snapshots graph state; `pydantic_graph.persistence` was removed in V2, because of the complexity of achieving consistent snapshotting with parallel execution"* ([builder docs](https://pydantic.dev/docs/ai/graph/builder/index.md)).
  - **Architectural consequence:** You cannot use built-in `pydantic-graph` persistence to snapshot/resume a paused graph across weeks. If `pydantic-graph` orchestrates multi-week HITL workflows, store your own workflow/domain state and `Conversation` in Postgres and re-enter a new workflow run upon approval.

#### 1.3 `DBOSDurability` vs. Deprecated `DBOSAgent`
- **Import & deprecation ([Pydantic AI DBOS docs](https://pydantic.dev/docs/ai/harness/dbos/index.md)):**
  - Install `pydantic-ai-harness[dbos]` and import `from pydantic_ai_harness.dbos import DBOSDurability`.
  - `pydantic_ai.durable_exec.dbos` keeps working until Pydantic AI **v3** without changing recorded workflow or step names.
  - `DBOSAgent` is **deprecated** and will be removed in v3 (not re-exported from `pydantic_ai_harness.dbos`). Setting `register_legacy_workflows=True` on `DBOSDurability` (with pinned `application_version`) lets a migrated worker recover in-flight `DBOSAgent`-era workflows until drained.
- **Exact contract differences ([Pydantic AI DBOS docs](https://pydantic.dev/docs/ai/harness/dbos/index.md), [Durable Exec API](https://pydantic.dev/docs/ai/api/pydantic-ai/durable_exec/index.md)):**
  - Construct `Agent(..., name='unique_agent_name', capabilities=[DBOSDurability(...)])` **before** calling `DBOS.launch()`.
  - `DBOSDurability` does **not** automatically wrap `agent.run()` in a DBOS workflow (`DBOSAgent` did). You must call `await agent.run(...)` inside your own `@DBOS.workflow()`; calling `agent.run()` outside a DBOS workflow executes non-durably without error.
  - `DBOSDurability` routes model requests, `MCPToolset` I/O, and `DynamicToolset` / `DynamicCapability` (`get_tools`, `validate_args`, `call_tool`) through DBOS steps (requiring explicit stable `id=` on `MCPToolset`/`DynamicToolset`/`MCP`/`Capability(tools=...)`).
  - **Plain `@agent.tool` / `FunctionToolset` functions run in workflow code**, NOT DBOS steps — side-effectful tools must delegate I/O to a `@DBOS.step()` and pass a deterministic external idempotency key `f'{DBOS.workflow_id}:{ctx.run_step}:{ctx.tool_call_id}'` (or a caller-supplied business ID if workflows may be forked with `DBOS.fork_workflow`, since forking assigns a new `workflow_id`).
  - **Runtime models & capabilities:** Unregistered `Model` instances passed to `agent.run(model=...)` raise `UserError` across step boundaries unless pre-registered via `DBOSDurability(models={...})` / `durability.register_model(...)`, or constructed deterministically inside the step via `ResolveModelId`. Likewise, `agent.override(capabilities=...)` must preserve the bound `DBOSDurability` from `agent.effective_root_capability.capabilities` or raise `UserError`.
  - **Streaming caveat:** Inside a DBOS workflow, `Agent.run_stream()` / `run_stream_events()` buffers events inside the model-request step and replays each part as a single full `PartStartEvent` rather than real-time token deltas unless an `event_stream_handler=` is passed to `DBOSDurability`.

#### 1.4 HITL Resume (`DeferredToolRequests` / `DeferredToolResults` + `Conversation`) vs. `application_version`
- **Recommended DBOS HITL pattern ([Pydantic AI DBOS HITL](https://pydantic.dev/docs/ai/harness/dbos/index.md#human-in-the-loop), [Deferred Tools docs](https://pydantic.dev/docs/ai/tools-toolsets/deferred-tools/index.md)):** **Exit-and-new-workflow**, NOT sleeping/blocking inside a `PENDING` workflow:
  ```python
  # Synthetic public example patterned after Pydantic AI DBOS HITL docs
  from dbos import DBOS
  from pydantic_ai import Agent, Conversation, DeferredToolRequests, DeferredToolResults
  from pydantic_ai_harness.dbos import DBOSDurability

  agent = Agent(
      'vercel:anthropic/claude-sonnet-4-5',
      name='review_assistant',
      output_type=[str, DeferredToolRequests],
      capabilities=[DBOSDurability()],
  )

  @agent.tool_plain(requires_approval=True)
  async def submit_external_action(item_id: str) -> str:
      return f'Action submitted for {item_id}'

  @DBOS.workflow()
  async def run_turn(
      prompt: str | None,
      conversation: Conversation | None = None,
      deferred_tool_results: DeferredToolResults | None = None,
  ) -> Conversation:
      result = await agent.run(
          prompt,
          conversation=conversation,
          deferred_tool_results=deferred_tool_results,
      )
      return result.conversation
  ```
- **Why `Conversation` (not `messages` alone) is required:** `result.conversation` preserves `messages`, `usage`, `conversation_id`, and **`deferred_tool_requests`** (which cannot be reconstructed from raw message history alone). Persist `Conversation` via `ConversationTypeAdapter` (`dump_json` / `validate_json`) or a `ConversationStore` ([Persistence docs](https://pydantic.dev/docs/ai/core-concepts/persistence/index.md)).
- **Resuming weeks later:** Rehydrate `conversation`, check `conversation.deferred_tool_requests is not None`, construct `results = conversation.deferred_tool_requests.build_results(...)` (validates `tool_call_id`s), and enqueue a **new** `@DBOS.workflow()` passing `(None, conversation, results)`.
- **Why this prevents multi-week `application_version` breakage ([DBOS Upgrading Workflows](https://docs.dbos.dev/python/tutorials/upgrading-workflows.md)):**
  - By default, DBOS computes `application_version` from a hash of workflow source code, and **DBOS only recovers workflows on the exact `application_version` they started on**.
  - Keeping a workflow `PENDING` via `DBOS.recv_async()` (default `timeout_seconds=60`; returns `None` on expiry, causing `HandleDeferredToolCalls` to decline) creates acute upgrade hazards across code deploys:
    - Any unpatched step change throws `DBOSUnexpectedStepError` on replay unless `DBOS.patch_async()` is added and either `application_version` is pinned manually, DBOS Enterprise `auto_upgrade=True` is enabled, or blue-green old-version workers stay running until drained.
    - Without version pinning or draining old workers, waiting workflows cannot recover after a new deploy unless manually forked (`DBOS.fork_workflow(..., application_version=...)`).
    - Furthermore, `HandleDeferredToolCalls` with a 3-parameter resume token explicitly raises `UserError` on DBOS until a DBOS waiter lands (cited in [Pydantic AI DBOS docs](https://pydantic.dev/docs/ai/harness/dbos/index.md#human-in-the-loop) as issue `#13200`).
  - With **exit-and-new-workflow**, the pre-pause workflow finishes cleanly (`SUCCESS`), nothing sits `PENDING` across weeks of human review, and the post-approval workflow starts on the latest deployed `application_version`.

---

### 2. Scale-to-Zero Vercel Functions vs. Persistent Python DBOS Worker & `vercel-workflow` Beta Gaps

#### 2.1 Concrete Failure Modes of Running DBOS Inside Scale-to-Zero Vercel Functions
Although DBOS documents a TypeScript/Next.js serverless pattern using `waitUntil` + a 1-minute Vercel Cron job ([DBOS on Vercel](https://docs.dbos.dev/integrations/vercel.md)), running a Python DBOS **worker** (`DBOS.launch()`) inside scale-to-zero Vercel Functions fails poorly for durable agent workloads:

1. **Duration ceilings & cron cold-gap latency:** Vercel Functions enforce hard `maxDuration` limits under Fluid compute — Hobby: **300s** max; Pro/Enterprise: **300s** default, **800s** max, **1800s** extended beta ([Vercel Limits](https://vercel.com/docs/functions/limitations)). Reaching `maxDuration` kills execution (`504 FUNCTION_INVOCATION_TIMEOUT`). Cron-based wakeups have a minimum 1-minute schedule interval (`* * * * *`), introducing up to ~60s dispatch latency when scaled to zero ([Vercel Cron Jobs](https://vercel.com/docs/schedules/cron-jobs)).
2. **DBOS pool & background-thread mismatch:** `DBOS.launch()` spawns background threads (queue polling, scheduled workflows, `LISTEN/NOTIFY` listener) and initializes a Postgres pool of `sys_db_pool_size` (default **20**; DBOS FAQ forbids `< 5`: *"Do not use values less than 5"* — [DBOS FAQ](https://docs.dbos.dev/faq.md), [DBOS Config](https://docs.dbos.dev/python/reference/configuration.md)).
3. **Container suspension leaks & PgBouncer incompatibility:** DBOS requires **direct / PgBouncer session mode** (incompatible with Neon `-pooler` transaction mode). Concurrent serverless Function instances (`N`) multiply direct Postgres connections (`N × sys_db_pool_size`), quickly hitting Neon `max_connections` (e.g., 112 at 0.25 CU, 450 at 1 CU, with 4 slots superuser-reserved) and instance FD limits (1,024 shared file descriptors). Worse, Neon documents that serverless **container suspension freezes CPU timers**, stalling pool cleanup threads and leaking zombie TCP sockets ([Neon Serverless Pooling](https://neon.com/docs/guides/serverless-connection-pooling); Vercel's `attachDatabasePool` helper is TypeScript/Node via `@vercel/functions`, not Python `dbos`).
4. **No live recovery or timers while scaled to zero:** When zero Function containers are running, crashed `PENDING` workflows, `DELAYED` retries, and scheduled jobs cannot recover until the next cron/HTTP invocation boots a process with matching `application_version`.
5. **Bundle limits & buffered streaming:** Vercel's Python runtime enforces a **500 MB** uncompressed limit by default (up to **5 GB** with Large Functions public beta on Fluid compute — [Vercel Python Runtime](https://vercel.com/docs/functions/runtimes/python), [Vercel Limits](https://vercel.com/docs/functions/limitations)), and DBOS buffers `run_stream()` inside steps anyway.

#### 2.2 Recommended Hybrid Architecture (`DBOSClient` / Worker HTTP API + Persistent Worker)
DBOS's Queue Worker pattern ([DBOS Queue Worker](https://docs.dbos.dev/python/examples/queue-worker.md), [`DBOSClient`](https://docs.dbos.dev/python/reference/client.md)) cleanly splits the tiers:
- **Vercel HTTP tier (Next.js or FastAPI on Vercel):** Handles user auth, tenant RBAC, `Conversation` storage/reads, and UI endpoints. It enqueues/resumes work either by calling the persistent worker's authenticated HTTP/RPC endpoint (zero DBOS Postgres connections from Vercel Functions) or via `DBOSClient` (`use_listen_notify=False` default, `system_database_pool_size=5` default, `enqueue_async`, `get_event_async`, `list_workflows_async`, `destroy()`). *Verify `DBOSClient` startup options against Neon `-pooler` before connecting directly from Vercel Functions (see Risk #1).*
- **Persistent lightweight Python DBOS worker** (long-lived container(s) on Cloud Run / Fly / Railway / ECS):
  - Runs `DBOS(config={..., "run_migrations": False, "use_listen_notify": True})`, `DBOS.listen_queues([...])`, `DBOS.launch()`.
  - Maintains a steady, bounded direct Postgres pool (`sys_db_pool_size`), recovers crashed workflows immediately, handles `VercelProvider` + `VERCEL_AI_GATEWAY_API_KEY` model calls, and exits cleanly when returning `DeferredToolRequests`.

#### 2.3 `vercel-workflow` Python SDK (Beta) vs. `DBOSDurability` Feature/Maturity Gaps
PyPI lists `vercel-workflow` at version `0.13.6` (`requires_python >= 3.11`; Vercel docs state `>= 3.12`) ([PyPI JSON](https://pypi.org/pypi/vercel-workflow/json)), and Vercel docs warn: *"The Python SDK is currently in beta. APIs and behavior may change"* ([Python Workflow docs](https://workflow-sdk.dev/docs/getting-started/python.md), [Vercel KB](https://vercel.com/kb/guide/python-and-durable-workflows)). Concrete gaps vs. `DBOSDurability`:

| Dimension | `DBOSDurability` (Pydantic AI + DBOS) | `vercel-workflow` Python SDK (`0.13.6` Beta) | Primary Source |
| :--- | :--- | :--- | :--- |
| **Maturity & Stability** | Established Python SDK (`dbos`); first-class Pydantic AI Harness integration | Explicitly **beta**; APIs and behavior may change before GA | [Pydantic AI DBOS](https://pydantic.dev/docs/ai/harness/dbos/index.md), [Vercel KB](https://vercel.com/kb/guide/python-and-durable-workflows) |
| **Pydantic AI Integration** | Native `DBOSDurability` capability (plus `StepPersistence` and `Conversation` HITL) | **None** in Pydantic AI (`Temporal`, `DBOS`, `Prefect`, `Lambda`, `Absurd` supported); requires manual `@wf.step` wrapping of `agent.run()` | [Pydantic AI Durable Exec](https://pydantic.dev/docs/ai/api/pydantic-ai/durable_exec/index.md) |
| **Runtime Spec Parity** | Full `dbos-transact-py` feature set (`fork_workflow`, `rewind_workflow`, queues, partitions, streams) | Python runtime pins an accepted spec range **`< 8`**, so runs cannot have hook tokens taken over via `experimental_force` (`HookConflictError` instead) and cannot read sealed streams (`WORKFLOW_SPEC_VERSION=6`) | [Workflow SDK `llms.txt`](https://workflow-sdk.dev/llms.txt) |
| **Self-Hosting & Retention** | Native Postgres (`psycopg` / `pg8000`) anywhere with isolated schema & no hook retention cap | On Vercel, requires `VERCEL_DEPLOYMENT_ID` (System Env Vars enabled); Vercel World caps hook `minRetention` at **30 days**; Postgres World (`@workflow/world-postgres`) is Node/TS + `graphile-worker` with no native Python World documented | [Vercel World](https://workflow-sdk.dev/worlds/vercel.md), [Postgres World](https://workflow-sdk.dev/worlds/postgres.md) |
| **State Isolation** | Explicit workflow/step serialization in Postgres | Optional `SandboxPolicy(share_sandboxes=True)` shares module globals across runs on the sandbox (global mutations risk cross-run state corruption) | [Python Workflow docs](https://workflow-sdk.dev/docs/getting-started/python.md) |

---

### 3. Neon Postgres Scale Integration (Schema Isolation, RLS, PgBouncer, `pgaudit`)

#### 3.1 Schema Isolation & Least-Privilege Migration Split
- **Isolated schema:** DBOS creates all 14 system tables (`workflow_status`, `workflow_input`, `workflow_output`, `operation_outputs`, `notifications`, `workflow_events`, `workflow_events_history`, `streams`, `external_objects`, `application_versions`, `workflow_schedules`, `durable_object_state`, `queues`, `dbos_migrations`) in `DBOSConfig['dbos_system_schema']` (default **`"dbos"`**) ([DBOS System Tables](https://docs.dbos.dev/explanations/system-tables.md), [DBOS Config](https://docs.dbos.dev/python/reference/configuration.md)). Keep multi-tenant application tables in a separate schema (e.g., `app` or `public`).
- **Role separation ([DBOS `migrate`](https://docs.dbos.dev/python/reference/dbos-class.md#migrate), [DBOS FAQ](https://docs.dbos.dev/faq.md)):**
  - Neon's default owner role (`neondb_owner`, member of `neon_superuser`) has DDL rights and **`BYPASSRLS`** ([Neon Security Overview](https://neon.com/docs/security/security-overview), [Neon Compatibility](https://neon.com/docs/reference/compatibility)). Never run user-facing/RLS queries as `neondb_owner`.
  - Run `DBOS.migrate(admin_direct_url, schema="dbos", application_role="dbos_worker")` (or `dbosctl sysdb migrate -r dbos_worker`) out-of-band during deploy using `neondb_owner`, and set **`"run_migrations": False`** on worker processes so `dbos_worker` has zero DDL privileges (`USAGE`, table/sequence DML, and function `EXECUTE` on schema `dbos` only).
  - **PL/pgSQL update caveat:** DBOS upgrades atomically drop and recreate functions like `dbos.enqueue_workflow` and `dbos.send_message`, so do **not** create Postgres views or `BEGIN ATOMIC` functions with tracked dependencies on DBOS functions ([DBOS System Tables](https://docs.dbos.dev/explanations/system-tables.md)).

#### 3.2 PgBouncer Transaction-Mode vs. Direct/Session-Mode Rules (Dual-DSN Requirement)
Neon's pooled endpoint (`-pooler`) runs PgBouncer in **`pool_mode=transaction`** (up to **10,000** client connections, `default_pool_size = 0.9 × max_connections`, `query_wait_timeout = 120s`, `max_prepared_statements = 1000`) ([Neon Connection Pooling](https://neon.com/docs/connect/connection-pooling), [Neon Serverless Pooling](https://neon.com/docs/guides/serverless-connection-pooling)). Direct connections follow `max_connections = max(100, min(4000, floor(compute_size × 450.61)))` (e.g., 112 at 0.25 CU, 450 at 1 CU, 901 at 2 CU, 4,000 at 9–56 CU; 4 reserved for superuser) ([Neon Compatibility](https://neon.com/docs/reference/compatibility)).

Because DBOS and transaction-pooled RLS have incompatible session requirements, use **two separate Neon connection strings**:

1. **`DBOS_SYSTEM_DATABASE_URL` → Neon Direct (unpooled) endpoint (`use_listen_notify=True`)**
   - DBOS FAQ specifies *"only in session mode, not in transaction mode"*, and DBOS's Neon guide says *"We recommend disabling connection pooling when connecting from DBOS"* ([DBOS FAQ](https://docs.dbos.dev/faq.md), [DBOS Neon Docs](https://docs.dbos.dev/integrations/neon.md)).
   - Budget `(worker_replicas × sys_db_pool_size) + pooler server pool + 4 reserved` safely below your minimum CU's `max_connections`. Configure scale-to-zero thoughtfully on Neon Scale: default 5-minute idle suspension triggers `terminating connection due to administrator command` on persistent DBOS connections ([Neon Connection Errors](https://neon.com/docs/connect/connection-errors)).
2. **`APP_DATABASE_URL` → Neon Pooled (`-pooler`) endpoint (transaction mode) with custom non-`BYPASSRLS` role (`app_runtime`)**
   - PgBouncer transaction mode returns server connections to the pool after each transaction without running `DISCARD ALL`. Session-scoped `SET app.org_id = ...` or `set_config(..., false)` **leaks tenant context across pooled clients**.
   - **Rule 1:** Wrap every tenant query in an explicit transaction (`BEGIN` ... `COMMIT`) and set tenant claims transaction-locally via `SET LOCAL` or `SELECT set_config('app.org_id', $1, true)` (`is_local=true`). Outside an explicit transaction, `SET LOCAL` silently does nothing.
   - **Rule 2:** Use distinct Postgres roles (`dbos_worker` vs. `app_runtime`) so PgBouncer maintains separate internal pools per `(user, database)`, preventing background jobs from starving HTTP request pools ([Neon Serverless Pooling](https://neon.com/docs/guides/serverless-connection-pooling)).
   - **Rule 3:** Do not send non-allowlisted startup parameters over `-pooler`; PgBouncer allows only `client_encoding`, `DateStyle`, `TimeZone`, `standard_conforming_strings`, `application_name`, `IntervalStyle`, and `default_transaction_read_only`, failing others with `unsupported startup parameter` ([Neon Connection Errors](https://neon.com/docs/connect/connection-errors)).

#### 3.3 `pgaudit.log_parameter = 'off'` and Audit Log Leakage Rules (Neon Scale HIPAA)
On Neon's **Scale** plan, enabling HIPAA (after org-level BAA acceptance; irreversible per project and restarts computes) preconfigures `pgaudit` with ([Neon HIPAA Compliance](https://neon.com/docs/security/hipaa)):
- `pgaudit.log = 'all, -misc'` (logs `READ`, `WRITE`, `FUNCTION`, `ROLE`, `DDL`, and `MISC_SET` such as `SET ROLE` / `SET LOCAL`, excluding `MISC` commands like `DISCARD`, `FETCH`, `VACUUM`, `SET`).
- `pgaudit.log_parameter = 'off'` (bound parameters `$1, $2` appear as `<not logged>`).
- `pgaudit.log_statement = 'on'` (full SQL text is logged), `pgaudit.log_catalog = 'off'`, `pgaudit.log_relation = 'off'`, `pgaudit.log_statement_once = 'off'`.

**Critical gotchas under `pgaudit`:**
1. **`pgaudit.log_parameter = 'off'` ONLY redacts bound parameters (`$1`), NOT inline SQL literals.** Executing `SET LOCAL app.user_id = 'user@example.com'` logs the full SQL text including `'user@example.com'` (`MISC_SET` + `log_statement = 'on'`). Prefer parameterized `SELECT set_config('app.user_id', $1, true)` via extended query protocol so no sensitive literal appears in SQL text, and use opaque UUIDs rather than emails/names/PHI. Neon also warns `CREATE ROLE ... PASSWORD '...'` logs plaintext credentials in pgAudit.
2. **Metadata/System-table PII prohibition:** Neon's HIPAA guide requires customers to ensure sensitive data/PHI is stored only in data rows and *"never be included in metadata, column names, table names, schema descriptions, or system-generated logs"*. Never put tenant names, emails, or PHI in DBOS workflow names, step names, `workflow_uuid`, `queue_name`, `schedule_name`, or `attributes`. Note also Neon's **Data API** is *not* HIPAA-compliant ([Neon HIPAA Compliance](https://neon.com/docs/security/hipaa)).
3. **Custom DBOS `serializer`:** DBOS defaults to Python `pickle` for `workflow_input`, `workflow_output`, and `operation_outputs` ([Pydantic AI DBOS docs](https://pydantic.dev/docs/ai/harness/dbos/index.md)). Supply a custom JSON/encrypted `serializer` in `DBOSConfig` for schema-evolution safety across Python deploys and payload confidentiality, and keep payloads under ~2 MB.

---

## Risks, Gotchas & Verification Checks

1. **Verify `DBOSClient` vs. Neon `-pooler` (`sys_db_idle_transaction_timeout_sec`):** `DBOSClient` defaults `use_listen_notify=False` and `sys_db_idle_transaction_timeout_sec=60` (`idle_in_transaction_session_timeout`). Verify on a test Neon branch whether `DBOSClient(system_database_url=POOLED_URL)` triggers `unsupported startup parameter` on PgBouncer (or whether passing `sys_db_idle_transaction_timeout_sec=0` / a custom `system_database_engine` avoids it, vs. having Vercel HTTP routes call the persistent worker's authenticated HTTP endpoint instead of opening any DBOS pool from serverless Functions).
2. **Verify `VercelProvider` model slugs & ZDR routing off-Vercel:** Test `Agent('vercel:anthropic/claude-sonnet-4-5', ...)` / `anthropic/claude-sonnet-4.5` inside the external persistent worker using `VERCEL_AI_GATEWAY_API_KEY` (not `VERCEL_OIDC_TOKEN`) and confirm ZDR/no-training provider preferences.
3. **Verify exit-and-new-workflow HITL across a simulated `application_version` bump:** Run `@DBOS.workflow()` -> trigger `DeferredToolRequests` -> persist `ConversationTypeAdapter.dump_json(conv)` -> deploy modified workflow code (new `application_version`) -> resume via a **new** `@DBOS.workflow()` with `DeferredToolResults` -> verify side-effectful `@DBOS.step()` runs once with idempotency key `f'{DBOS.workflow_id}:{ctx.run_step}:{ctx.tool_call_id}'`.
4. **Verify RLS isolation & `pgaudit` behavior on Neon:** Confirm `app_runtime` has `rolbypassrls = false` and is not a member of `neon_superuser`; test cross-tenant isolation and empty/null setting fail-closed behavior inside explicit `BEGIN ... COMMIT` transactions over `-pooler` using parameterized `set_config(..., $1, true)`; confirm `dbos_worker` has zero DDL rights (`run_migrations=False`) and zero access to `app` schema tables.
5. **Verify Neon Scale CU sizing & scale-to-zero settings:** Ensure minimum Neon CU provides `max_connections` comfortably above `(worker_replicas × sys_db_pool_size) + pooler_max_server_conns + 4`, and disable or extend scale-to-zero on persistent worker computes to avoid idle `terminating connection due to administrator command` churn.
6. **Verify custom `DBOSConfig['serializer']` before production:** Confirm Pydantic `Conversation` and domain types round-trip through a custom JSON/encrypted serializer rather than Python `pickle`, keeping large documents/artifacts in object storage rather than DBOS tables.

---

## Primary Sources

- [Pydantic AI — DBOS Durability](https://pydantic.dev/docs/ai/harness/dbos/index.md)
- [Pydantic AI — Durable Execution API (`DBOSDurability`, `DBOSAgent`)](https://pydantic.dev/docs/ai/api/pydantic-ai/durable_exec/index.md)
- [Pydantic AI — Deferred Tools & Human-in-the-Loop](https://pydantic.dev/docs/ai/tools-toolsets/deferred-tools/index.md)
- [Pydantic AI — Persistence (`StepPersistence`, `Conversation`)](https://pydantic.dev/docs/ai/core-concepts/persistence/index.md)
- [Pydantic AI — OpenAI-Compatible Providers (`VercelProvider`)](https://pydantic.dev/docs/ai/models/compatible-apis/index.md)
- [Pydantic AI Source — `pydantic_ai/providers/vercel.py`](https://raw.githubusercontent.com/pydantic/pydantic-ai/main/pydantic_ai_slim/pydantic_ai/providers/vercel.py)
- [Pydantic AI — `pydantic_graph.basenode` API (`BaseNode`, `GraphRunContext`, `End`)](https://pydantic.dev/docs/ai/api/pydantic_graph/basenode/index.md)
- [Pydantic AI — `pydantic-graph` Graph Builder API (and V2 persistence removal)](https://pydantic.dev/docs/ai/graph/builder/index.md)
- [Pydantic AI — V1 → V2 Migration Map](https://pydantic.dev/docs/ai/overview/migration/index.md)
- [DBOS Python Docs — Configuration (`DBOSConfig`)](https://docs.dbos.dev/python/reference/configuration.md)
- [DBOS Python Docs — `DBOS` Class (`launch`, `listen_queues`, `migrate`, `destroy`)](https://docs.dbos.dev/python/reference/dbos-class.md)
- [DBOS Python Docs — `DBOSClient` Reference](https://docs.dbos.dev/python/reference/client.md)
- [DBOS Python Docs — Contexts (`recv_async`, `patch`, `fork_workflow`)](https://docs.dbos.dev/python/reference/contexts.md)
- [DBOS Python Docs — Upgrading Workflow Code (`patch`, `application_version`, `auto_upgrade`)](https://docs.dbos.dev/python/tutorials/upgrading-workflows.md)
- [DBOS Python Docs — Queue Worker Example](https://docs.dbos.dev/python/examples/queue-worker.md)
- [DBOS Explanations — System Database Tables & PL/pgSQL Functions](https://docs.dbos.dev/explanations/system-tables.md)
- [DBOS Integrations — Neon](https://docs.dbos.dev/integrations/neon.md)
- [DBOS Integrations — Vercel](https://docs.dbos.dev/integrations/vercel.md)
- [DBOS Troubleshooting & FAQ](https://docs.dbos.dev/faq.md)
- [Vercel Functions — Limits](https://vercel.com/docs/functions/limitations)
- [Vercel Functions — Python Runtime](https://vercel.com/docs/functions/runtimes/python)
- [Vercel Cron Jobs](https://vercel.com/docs/schedules/cron-jobs)
- [Vercel KB — Build Durable Workflows in Python on Vercel](https://vercel.com/kb/guide/python-and-durable-workflows)
- [Workflow SDK — Python SDK (Beta)](https://workflow-sdk.dev/docs/getting-started/python.md)
- [Workflow SDK — Vercel World](https://workflow-sdk.dev/worlds/vercel.md)
- [Workflow SDK — Postgres World](https://workflow-sdk.dev/worlds/postgres.md)
- [Workflow SDK — Index (`llms.txt` Python spec `< 8` restriction)](https://workflow-sdk.dev/llms.txt)
- [PyPI — `vercel-workflow` (`0.13.6`)](https://pypi.org/pypi/vercel-workflow/json)
- Vercel AI Gateway Live MCP (`get_ai_gateway_model` for `anthropic/claude-sonnet-4.5`, `anthropic/claude-sonnet-4-5`, `openai/gpt-5`)
- [Neon Docs — Connection Pooling (`PgBouncer` transaction mode)](https://neon.com/docs/connect/connection-pooling)
- [Neon Docs — Serverless Connection Pooling](https://neon.com/docs/guides/serverless-connection-pooling)
- [Neon Docs — Connection Errors (`Unsupported startup parameter`, `max_connections`)](https://neon.com/docs/connect/connection-errors)
- [Neon Docs — Postgres Compatibility (`max_connections` formula, `neon_superuser`)](https://neon.com/docs/reference/compatibility)
- [Neon Docs — Row-Level Security with Neon](https://neon.com/docs/guides/row-level-security)
- [Neon Docs — HIPAA Compliance & `pgAudit` (`pgaudit.log_parameter = 'off'`)](https://neon.com/docs/security/hipaa)
