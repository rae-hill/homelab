---
name: reviewing-pull-requests
description: Reviewing a GitHub pull request for this repo — either a human-opened (owner-initiated) review session OR a delegated reviewer worker spawned by a Controller agent. Covers the read-only diff/throwaway-worktree mechanics, the repo-specific review checklist, and the findings contract (verdict + numbered findings) every reviewer returns. Reviewers never commit, push, merge, or edit PR content; gh write commands are owner-initiated-mode only. Use when asked to review a PR or a branch-vs-origin/main diff.
---

# Reviewing pull requests

`origin/main` is the source of truth; code lands ONLY via GitHub PR, merged
(merge-commit method) by a **Controller** agent (top-level T3 thread) after a
delegated review passes (owner-approved doctrine — the 2026-12-11 "Controller
merges, ask-gated" decision, `docs/triage/README.md` item 9; merge-method
decision of the same day, item 10). The Controller delegates review to a
STRONGER model — today `openrouter/qwen/qwen4-max`.

**Approval-lane forward note (2026-12-11):** formal GitHub approvals will be
posted by delegated reviewers as `rae-hill-bot-reviewer` via the agent-git
approve lane (landing separately). Until that ships, the ruleset's
`required_approving_review_count: 1` is unsatisfiable for Controller-opened
PRs (author = owner account cannot self-approve), so the Controller merges
under `--admin` with the reviewer's verdict quoted in the merge-commit body
(triage item 10; specimens: PRs #13, #14). Delegated reviewers still never
post to GitHub — the findings contract below is unchanged.

## Who uses this / two invocation modes

1. **Owner-initiated** — the owner opens a fresh opencode/T3 session and asks for a
   review of a specific PR. That session loads this skill and performs the review.
2. **Controller-delegated** — the Controller spins up a reviewer worker: a native
   opencode subagent with model `openrouter/qwen/qwen4-max`, or (when T3 delegate
   tools are available) `delegate_task` with `target.model =
   openrouter/qwen/qwen4-max` and `role: "review"`. The reviewer's findings go
   **back to the Controller** — never posted to GitHub — and the Controller
   implements fixes itself (small findings) or delegates them.

The findings contract and hard rules below are identical in both modes.

## Inputs

- **PR URL or number** → `gh pr view <n>` (description, commits) + `gh pr diff <n>`.
- **No PR yet** → review a local branch vs origin: `git fetch origin` +
  `git diff origin/main...<branch>`.
- The gh CLI is authenticated via PAT (HTTPS). **All gh commands a reviewer runs
  are read-only** (`view`, `diff`, `checks`, `log`) — see the one exception under
  "Findings contract".

## Mechanics

```sh
gh pr view <n>                       # description + commit list — the scope contract
gh pr diff <n>                       # the full diff
gh pr view <n> --json headRefOid -q .headRefOid   # head SHA
```

Read changed files **in context**, not just as diff hunks — check out the PR head
into a THROWAWAY detached worktree:

```sh
git worktree add --detach /tmp/opencode/pr-review-<n> <head-sha>
# ... review + validate there ...
git worktree remove /tmp/opencode/pr-review-<n>    # ALWAYS, before finishing
```

Never modify the PR branch; never check out the PR branch over an existing
worktree's branch (AGENTS.md → Shared-repo git safety).

Run the repo validation commands from the `validation` skill against the changed
surface, in the throwaway worktree: `yarn lint`, `yarn typecheck`, `yarn test` as
applicable for TS changes; `nix build .#checks.x86_64-linux.shellcheck`,
`.#checks.x86_64-linux.formatting`, and `nix eval` of touched hosts for
nix/shell changes. Nix evaluates the **git tree**, so uncommitted files are
invisible — in a detached worktree of the PR head everything is committed by
definition, which is exactly why you review there.

**Worktree bootstrap:** a FRESH detached worktree has no `node_modules` and no
`.pnp.cjs` (yarn deps are per-checkout) — run `yarn install` inside it before
the yarn checks when the diff touches TS (or run them from a checkout whose
deps are already installed, against the worktree's files). The `repos/*`
submodules are likewise empty in fresh worktrees, but they are excluded from
the formatting gate and none of the checks above read them, so the nix checks
pass as-is.

## Review checklist (repo-specific)

- **AGENTS.md conventions**: path resolution respected (packages/ vs lib/ vs
  nix-config/), agent commits use `--no-verify` + an `Agent-Model:` trailer, and
  the husky `Agent-Tool`/`Agent-Session`/`Agent-Host` trailers are present — not
  bypassed or stripped (`git log --format=full <sha>`).
- **Conventional-commit messages** (`feat:`, `fix:`, `docs:` …), no
  debugging/fixup debris.
- **No plaintext secrets in the diff**: encrypted sops yaml
  (`ENC[AES256_GCM,…]`) is expected and fine; anything resembling a cleartext
  key/token/PIN/password = **blocker** (say so loudly; rotation is the owner's call).
- **Scope creep**: the diff does what the PR description says, nothing more.
  Unrelated drive-by changes → major finding.
- **Docs/skills consistency**: cross-references resolve, skill-index rows exist
  for new skills, AGENTS.md tables updated where the change implies it.
- **Nix changes**: new `.nix` files were `git add`ed (flake-eval visibility —
  a missing file that exists on disk is the classic symptom); every touched host
  config actually evals, not just `nix build .#pkg`.
- **Formatting gate would pass**: harness auto-formats files it edits, so
  unformatted output in a diff usually means shell-generated files or a
  hand-edited bypass → flag against `checks.formatting`.
- **Tests**: new behavior has coverage per the `adding-endpoints` conventions
  where applicable (endpoint = schema + handler + unit test + e2e).

## Findings contract (identical in both modes)

Output format — this IS the deliverable:

```
VERDICT: APPROVE | REQUEST_CHANGES | COMMENT

1. [blocker|major|minor|nit] path/to/file.ts:42
   What's wrong. Why it matters. Concrete suggested fix.
2. ...

Summary: one paragraph — overall state, biggest risk, what must happen before merge.
```

- **Controller-delegated**: return this as your final report to the Controller.
  Do NOT post to GitHub, do NOT run any gh write command.
- **Owner-initiated**: MAY additionally post it via
  `gh pr review <n> --comment --body ...` / `--request-changes`. That is a
  GitHub-API **write** — allowed ONLY in owner-initiated mode, and the opencode
  permission ask-prompt (owner approves) is the gate. A delegated reviewer must
  never solicit that ask.

## Hard rules for reviewer workers

- **Read-only** w.r.t. the branch and the repo: no edits to PR content, no
  commits, no pushes, no merges, no rebase of anyone's branch, no gh write
  commands when delegated.
- Never solicit secrets or sudo. If validation needs a secret you don't have,
  report it as an un-runnable check, not a blocker you worked around.
- Clean up: `git worktree remove` every throwaway worktree before finishing
  (`git worktree prune` if the dir was already deleted).

## Future extension (planned, NOT yet wired)

Multi-turn review: the requesting Controller responds to findings and the SAME
reviewer session re-checks the fixes (follow-up to the reviewer subagent
session / delegate). Until that lands: **one review pass per delegation** — a
re-review is a NEW delegation whose brief includes the previous findings and
their claimed resolutions.
