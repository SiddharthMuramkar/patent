# Patent drafting pilot

Private, invite-only workflow for **fictional examples only**. The app freezes and queues intake, drafts with a local script, and shows revision-specific findings, questions and evidence links. A structural pass is not a judgment of technical support or legal sufficiency. No external inference or DOCX in this slice.

## Run locally

- Web: `cd web && npm ci && npm run dev` (Node 24).
- Worker: `cd worker && uv sync --locked && uv run --locked python -m patent_worker` (Python 3.12–3.14). Set its environment separately.
- Use the environment templates and [provider setup](docs/pilot-setup.md). The normal application has no local auth bypass. Use the in-app fictional example, not material about a real invention.

Integration tests need `uv` and a disposable **local** Postgres cluster with trusted localhost connections and permission to create test databases and roles. They run with separate schema, web and worker roles; the WorkOS identity source is substituted only at the test seam.

```sh
PATENT_TEST_ADMIN_DATABASE_URL=postgresql://postgres@127.0.0.1:55437/postgres \
  lockf -k /tmp/heavy.lock npm --prefix web test
lockf -k /tmp/heavy.lock npm --prefix web run check
lockf -k /tmp/heavy.lock npm --prefix web run build
```
