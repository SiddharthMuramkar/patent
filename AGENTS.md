## Branches and worktrees

Create every branch in its own git worktree at `.worktrees/<branch-name>` (`git worktree add -b <branch-name> .worktrees/<branch-name>`). Keep the repo root on `main` and place all new branches and worktrees under `.worktrees/` (this repo convention overrides any global worktree path).

## Agent skills

### Issue tracker

GitHub Issues: read [the tracker guide](docs/agents/issue-tracker.md) to publish or work a ticket, or run Wayfinder.

### Triage labels

Default five roles: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` + `docs/adr/` at repo root. See `docs/agents/domain.md`.
