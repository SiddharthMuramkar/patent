# Issue tracker: GitHub

[GitHub Issues](https://github.com/SiddharthMuramkar/patent/issues) is the source of truth. `.scratch/` holds archived tickets and research only.

**GitHub is public.** Use synthetic examples and public sources. Keep real claims, inventor notes, drawings, drafts, other confidential material, and secrets out of commits, issues, comments, and attachments.

## Issue operations

Set `export GH_REPO=SiddharthMuramkar/patent`. Before writing, verify `gh repo view --json nameWithOwner` matches this repo.

- **Publish** a ticket or spec: `gh issue create --title "..." --body-file <file>`.
- **Fetch** a ticket: `gh issue view <n> --json title,body,state,labels,comments`. List with `gh issue list --state open`; use [triage labels](triage-labels.md) to filter.
- **Link** a sub-issue: `gh issue create --parent <parent> ...` or `gh issue edit <parent> --add-sub-issue <child>`.
- **Block** a ticket: `gh issue create --blocked-by <blocker> ...` or `gh issue edit <child> --add-blocked-by <blocker>`. Native dependencies are authoritative; all blockers must be closed before starting.
- **Triage and close**: use `gh issue edit <n> --add-label <label>` (or `--remove-label`). Post the outcome with `gh issue comment <n> --body-file <file>`, then `gh issue close <n>`.

**PRs as a request surface: no.**

## Wayfinding operations

1. **Map**: one issue labelled `wayfinder:map`, with Destination, Notes, Decisions so far, Not yet specified, and Out of scope. Add decision tickets as native sub-issues with `wayfinder:research`, `wayfinder:prototype`, `wayfinder:grilling`, or `wayfinder:task`, not triage labels.
2. **Frontier**: use `gh issue view <map> --json subIssues`. Pick the first open child in map order with no assignee and no open blocker. Check candidates with `gh issue view <child> --json assignees,blockedBy`.
3. **Claim**: `gh issue edit <child> --add-assignee @me` before starting.
4. **Resolve**: comment with the answer, close the child, and append a one-line decision with its issue link under **Decisions so far** in the map.
