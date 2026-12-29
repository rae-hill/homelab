---
name: controller-workflow
description: Operating as a Controller agent — the top-level T3-level thread the owner talks to: worktree setup, delegating worker agents, pushing branches, and creating/reviewing/merging GitHub PRs. origin/main is the source of truth and code lands ONLY via a PR merged with the merge-commit method (2026-12 flip; GitHub git transport is SSH+YubiKey primary — owner decision 2026-12-10 — with HTTPS+PAT only as an owner-authorized fallback). CONTROLLER-LEVEL ONLY — workers/subagents never push, never create or merge PRs, never deploy, never solicit secrets or ask-prompts. Supersedes the former pushing-to-main skill, deleted in the same change. Use when a Controller branches, delegates, pushes, opens or merges a PR, syncs local main, or hits a GitHub auth failure.
---

# Controller agent workflow (Controller only)

> **Supersedes `pushing-to-main`.** `.opencode/skills/pushing-to-main/` is
> deleted in the same change that adds this skill — direct pushes to `main`
> are gone; landing is PR-only. Any older doc/runbook still citing
> `pushing-to-main` means this skill.
>
> **Skill-name remap.** `docs/agentic-cicd-plan.md` drafted the author-side
> skill as `opening-prs` and the reviewer-side skill as `reviewing-prs`; the
> shipped names are `controller-workflow` and `reviewing-pull-requests`. Any
> doc still citing the drafted names means the shipped skills.

## Roles: Controller vs worker

- **Controller** = a top-level T3-level agent the owner talks to. It
  orchestrates **workers** (opencode subagents / T3 delegates) _and_ does
  one-off tasks itself. Only the owner and Controllers push, open/merge PRs,
  or deploy (`deploying-hosts` skill).
- **Delegation policy:** if a task splits easily into independent parallel
  pieces (disjoint file sets), the Controller SHOULD delegate to workers.
  Small, sequential, or interactive tasks — "update the nix yarn hashes"
  (`nix-hashes`), owner conversations, secret provisioning (`sops`/sudo are
  denied to agents anyway) — the Controller just does itself; delegating
  those is waste.
- **Workers NEVER:** push, create or merge PRs, deploy, solicit secrets/sudo,
  solicit an opencode ask-prompt, or talk to the owner. They stop at finished
  edits/commits inside their worktree/branch (agent commit conventions still
  apply: `git commit --no-verify` + `Agent-Model:` trailer, AGENTS.md →
  Commits) and report back: files changed, key decisions, validation status.
- **T3 has no native skill mechanism** (checked vendored `repos/t3code`
  v0.1.8 `docs/user/`): the composer's `$` menu surfaces the _provider's_
  skills, so T3-driven Controllers load this opencode skill from
  `.opencode/skills/` (pull it explicitly with `$controller-workflow`). The
  managed policy (`nix-config/modules/ai/ai-t3code/policy.nix`) constrains
  telemetry/updates/drivers only — nothing git-related; the opencode
  permission asks + this skill + AGENTS.md are the whole mechanism. There is
  likewise no technical Controller-vs-worker gate: `git push` and the `gh`
  writes are **ask** for everyone
  (`nix-config/modules/ai/ai-opencode/permissions.nix`), so a worker must
  simply never run them.

## Worktrees

- **Every Controller works in its OWN git worktree** — opencode
  `worktree_create` + `session.move` (make it the session's cwd), or T3
  `workspaceStrategy`. **Never work in the primary checkout**
  (`/home/jacob/git/homelab`): the owner works on `main` there, unperturbed.
  The primary checkout is used by agents for exactly two MUTATING things: the
  `--ff-only` sync of local `main` below, and deploys (`deploying-hosts`).
  (Read-only exception: the `.husky/_` hook bootstrap in step 3 below copies
  FROM the primary checkout.)
- **Workers** get one of two setups, chosen by the Controller:
  - (a) **Share the Controller's worktree** when the file sets are disjoint —
    the worker edits, the Controller integrates and commits. Cheapest; no
    merge step.
  - (b) **Own sub-worktree/branch from the Controller's HEAD** for parallel or
    risky work — the Controller merges worker branches into its integration
    branch (integration-branch pattern), so **one task = one branch = one
    PR**. Give the worker explicit file boundaries to keep merges trivial.

## Source of truth: `origin/main` (flipped 2026-12)

- **`origin/main` is authoritative** — it used to be local `main`. Code enters
  `main` ONLY via a GitHub pull request, **merged (merge-commit method) by
  the Controller after a delegated review passes** (owner decision
  2026-12-11 — `docs/triage/README.md` item 10).
- **Local `main` is a sync-only mirror**: `git fetch` + `git merge --ff-only
  origin/main`, run from the PRIMARY checkout only. Never commit to it, never
  move its ref from a linked worktree, never rebase work onto it (branch from
  `origin/main` instead).
- **Why:** the owner is standing up GitHub Actions CI/CD that deploys the
  fleet on merge to `main`. Until that lands, deploys stay manual per the
  `deploying-hosts` skill (owner + Controller only).

## Push → PR → merge → sync (Controller only)

1. **Branch from current `origin/main`** — `git fetch` first, then
   `git switch -c <branch> origin/main` (or branch from the Controller's
   worktree HEAD, which was itself cut from a fresh `origin/main`).
2. **Do the work** (delegate per policy) and **run validation on the exact
   tree being published**: `yarn lint`, `yarn typecheck`, `yarn test` (as
   applicable), `nix build .#checks.x86_64-linux.shellcheck`,
   `nix build .#checks.x86_64-linux.formatting`, plus `nix eval` of every
   touched host/home config (`validation` skill; `nix build .#pkg` green ≠
   host config evaluates).
3. **Review the log and diff being published**: `git log --oneline
   origin/main..HEAD` — every commit expected, no debugging/fixup debris, no
   worker branch you cannot account for, agent commits carry their
   `Agent-Tool`/`Agent-Session`/`Agent-Host`/`Agent-Model` trailers.
   **Trailers missing?** Fresh worktrees lack the generated, self-ignored
   `.husky/_` hooks dir (only `yarn install` creates it), so git finds no
   hooks and skips them SILENTLY — fix with
   `cp -r /home/jacob/git/homelab/.husky/_ <worktree>/.husky/_` before
   committing (verified 2026-12-09). Then
   `git diff --stat origin/main..HEAD` for secrets: encrypted sops yaml
   (`ENC[AES256_GCM,…]`) is fine and expected; plaintext keys/tokens/PINs are
   a **hard stop** (unwind before pushing, tell the owner, rotate anything
   exposed).
4. **`agent-git push -u origin <branch>`** — the **permission-gate plugin's** ask
   card is the human gate (POST-DEPLOY; interim posture until the plugin is
   deployed: chat authorization is the gate — `docs/permission-gates.md`.
   The plain opencode ask-prompt alone is overridden under T3 full-access —
   the plugin hook is what actually emits the card). The Controller may
   solicit it; **workers may not**.
5. **`agent-git pr create`** (creates the PR as the write bot `rae-hill-bot`, not the
   owner account; commits are authored by `rae-hill` — the owner's green squares — with
   `rae-hill-bot` as committer/signer), then **wait for the repo's PR-Agent review**
   (`.github/workflows/pr-agent.yml` runs after CI completes as the `PR Agent` workflow run
   and publishes a `PR Agent - Review` check plus its review comment). Read the review
   comment and the verdict check:
   - **Address findings** on the same branch, push with `agent-git push`, and wait for the
     fresh review on the new head (a push invalidates the previous approval and PR-Agent
     re-reviews after the new CI run). Repeat until clean.
   - If PR-Agent's gated auto-approval fires (`no_concerns_found`: CI green, head current
     with base, human authors, no sensitive paths/risky shapes, changed lines under the cap,
     whole PR reviewed; it approves as `github-actions[bot]`), proceed to merge — no owner
     action needed.
   - If PR-Agent will NOT auto-approve (model verdict `needs_review` or `changes_required`,
     sensitive paths such as `.github/workflows/**` or `.pr_agent.toml`, CI failure, diff
     over the cap, or no verdict), **notify the owner via the notification MCP `notify`
     tool** (severity `normal`) with the PR URL and the `PR Agent - Review` verdict/reason,
     then wait for her approval. The Controller MUST NOT approve its own PRs:
     **`agent-git approve` is disabled** and the coding agent must not self-approve.
     A delegated stronger-model review per `reviewing-pull-requests` may still be used for
     extra scrutiny, but it does not replace PR-Agent or the ruleset's approval.
6. **Merge with `gh pr merge --merge`** — the **merge-commit method is the
   standard** (owner decision 2026-12-11, `docs/triage/README.md` item 10):
   GitHub's rebase-and-merge regenerates commits server-side and CANNOT
   re-sign them (docs-confirmed: "GitHub doesn't have access to the
   committer's private signing keys" — github.com docs,
   about-commit-signature-verification), which is fundamentally incompatible
   with the `required_signatures` ruleset; a merge commit lands the PR
   commits untouched (SHAs, SSH signatures, `Agent-*` trailers preserved)
   with GitHub GPG-signing the merge commit itself (`verified: true` —
   observed live on #13 `5d4ec6ce07` and #14 `1a9a2097f1`). `gh pr merge`
   rides the API lane, fully headless — owner-absent merges are authorized
   ("y'all can merge automatically, no need to wait for me"). The
   permission-gate plugin's ask card (POST-DEPLOY; interim posture per
   `docs/permission-gates.md`) remains
   the Controller's approval gate; the live `protec main` ruleset
   (required_signatures + 1 approval + last-push approval, merge-only) is
   the server-side gate. The required approval comes from **PR-Agent's gated
   auto-approval** (or the owner) — never from the Controller's own
   reviewer-bot lane (`agent-git approve` is disabled). **Never squash** —
   destroys the per-commit `Agent-*` trailers (repo-level squash is disabled
   server-side); **never force-push.** If GitHub rejects the merge as
   stale/conflicted, **do not rebase** — a rebase rewrites every replayed
   commit and a rewritten commit is unsigned unless re-signed, which is
   exactly what `required_signatures` rejects (`docs/`: AGENTS.md →
   Shared-repo git safety, currency bullet, measured 2026-12-23). In
   preference order: (a) `git merge origin/main` into the branch and commit
   the merge **signed** — `git merge --no-commit --no-ff origin/main` then
   `agent-git commit --no-edit` (verified: two parents, original SHAs and
   signatures intact, merge commit signed; GitHub checks it too, so it MUST
   be signed); (b) accept the stale base when there is no file overlap and
   `mergeStateStatus` is `MERGEABLE` — the merge-commit method lands the
   original signed commits and GitHub signs the merge commit itself, which is
   what carried PRs #54–#58 on 2026-12-23 (not a single rebase). Rebasing
   and force-pushing is the last resort and needs the owner's explicit OK
   (`--force-with-lease` on that PR branch only — a PR branch nobody else has
   checked out — `main` is never force-pushed, see bans). Record a
   force-push in the report. There is no re-sign lane in
   `scripts/agent-git.sh` (verified 2026-12-23), so a rebase means re-signing
   by hand first.
7. **Sync local `main`** from the PRIMARY checkout: `git fetch origin` +
   `git merge --ff-only origin/main` (keep every other worktree's base
   current, below).
8. **Report plainly:** PR URL, merged SHA range, what it contained (which
   workers'/threads' work), validation status, and anything the owner waived.

**Before every push:** a stale base is a divergence risk to MANAGE, not a
rebase queue — and since 2026-12-23 **it is not a rebase trigger at all**.
It used to say: "rebase active Controller/worker branches onto the current
`origin/main` … keep your own worktree rebased as `origin/main` moves." That
contradicted the merge-commit rule above (a rebase rewrites commits, a
rewritten commit is unsigned unless re-signed, and `required_signatures`
rejects exactly those), and the ruleset does not even ask for it —
`strict_required_status_checks_policy` is `false` on `protec main`, so
GitHub never requires a branch to be up to date. Branch from current
`origin/main` at the start; if the branch must absorb new `main`, **merge
`origin/main` into it and sign the merge commit** (`git merge --no-commit
--no-ff origin/main` → `agent-git commit --no-edit`); otherwise accept the
stale base once `MERGEABLE` is confirmed with no file overlap. Full
preference order, measurements and the #54–#58 incident: AGENTS.md →
Shared-repo git safety, currency bullet. Keep worktrees short-lived and land
or park finished work promptly — that, not rebasing, is what keeps the
divergence window small.

## GitHub auth

- **Primary git transport = SSH + YubiKey** (owner decision 2026-12-10,
  re-affirmed at review round 1 on 2026-12-11 — `docs/triage/README.md`
  item 1): `origin` is `git@github.com:rae-hill/homelab.git` in the primary
  checkout AND every worktree, so pushes/fetches ride SSH regardless of any
  `gh` setting. (`gh config get git_protocol` reports `ssh` in
  `~/.config/gh/config.yml` — flipped by the owner 2026-12-11 10:47 local;
  the setting only affects URLs `gh` itself constructs, e.g.
  `gh repo clone`, not `origin`.)
  Pushes/fetches authenticate with the **touch-required** auth key
  `id_ed25519_sk_nano_auth` (`docs/nano-yubikey-ssh-enrollment.md` §7–§8):
  the owner physically touches the nano to open a **15-minute ControlMaster
  warm window** (`~/.ssh/config`: `controlPersist 15m`,
  `nix-config/home-configs/jacob-nixos.nix`); within the window further
  pushes need no touch. Warm it ahead of a batch with
  `ssh -T git@github.com`. The permission-gate plugin's ask cards (POST-
  DEPLOY; interim posture per `docs/permission-gates.md`) on
  `git push` / `gh pr merge` are the owner's
  **approval** gate; the **physical** gate (touch on a cold window) applies
  to the **SSH git transport ONLY** — the `gh` API lane (PR merges) has no
  touch and never had one (2026-12-11 audit correction: the earlier
  "both are real / never claim a publish has no physical-presence gate"
  claim over-stated the API lane). Never claim an SSH-transport publish
  has no physical-presence gate, and never claim an API-lane merge has
  one.
- **The `gh` CLI / GitHub MCP API lane rides a token, NOT the git
  transport**: the active `gh` credential is the `GH_TOKEN` OAuth env token
  (the author PAT for the MCP wrapper is provisioned per
  `docs/github-mcp.md` §4). That lane covers PR lifecycle ops (`gh pr
  create/view/diff`, MCP `create_pull_request`); it never carries git
  content — the MCP wrapper deliberately excludes `push_files`, and agent
  branch pushes go through git/SSH, where commit signing + the nano key
  already apply.
- **Commit signing is unchanged and touch-free**: `gpg.format=ssh`,
  `user.signingkey = ~/.ssh/yk_ssh_keys/id_ed25519_sk_nano`, enrolled
  `-O no-touch-required -O verify-required`, PIN fed non-interactively via
  `SSH_ASKPASS` (`docs/nano-yubikey-ssh-enrollment.md` is the source of
  truth). The nano must be plugged in, and **multiple tokens plugged in breaks
  headless signing** (runbook failure-mode table, verified 2026-12-08).
  GitHub verifies SSH signatures regardless of the push transport, so HTTPS
  pushes still show **Verified**.
- **Fallback (owner-authorized ONLY) = HTTPS + PAT** via the `gh`
  credential helper (`gh auth setup-git` rewrites the remote to
  `https://github.com/…`). This is a demoted, documented fallback — never
  the default (owner decision 2026-12-10: SSH + YubiKey stays primary;
  triage item 1).
- **Signing fails with `agent refused operation`?** Desktop/T3-spawned
  sessions can inherit GNOME seahorse as `SSH_ASKPASS` instead of the HM
  session variable. Fix per-command (do NOT disable signing):
  `export SSH_ASKPASS=$HOME/.nix-profile/bin/ssh-sk-askpass
  SSH_ASKPASS_REQUIRE=force
  SSH_SK_PIN_FILE=$HOME/.config/sops-nix/secrets/ssh_sk_pin` before the
  `git commit` (proper fix — wiring these into the T3 service env — is a
  pending follow-up; verified 2026-12-09).
- **If an SSH push hangs, it is waiting for a touch**: tell the owner (or
  ask them to warm the window with `ssh -T git@github.com`). Do not
  kill/retry in a loop, do not switch credentials (no PAT/HTTPS fallbacks
  without the owner) — rule restored verbatim from the retired
  `pushing-to-main` skill.
- **PAT/token expiry surfaces as 401/403 from `gh` API calls** (not from
  git pushes): re-provision per `docs/github-mcp.md` §4 (owner step) or
  `gh auth login`. Git pushes/fetches over SSH are unaffected.

## Still forbidden for everyone (Controller included)

- Any force-push or history rewrite of `main` — `reset`, `branch -f`,
  `update-ref`, `--update-head-ok`, force refspecs. Ever, by anyone.
- Moving a branch another worktree has checked out.
- **Rewinding is not debugging.** Diagnose read-only: `git bisect`,
  `git stash`, or a throwaway `git worktree add --detach <dir> <rev>` you can
  delete. A `git reset` on shared `main` requires explicit owner permission.
- **Recovery when history looks wrong:** objects are almost certainly still
  there — `git reflog show main` before doing ANYTHING, compare on-disk state
  to a known commit by tree hash (throwaway `GIT_INDEX_FILE` +
  `git write-tree`), tag a snapshot (`git commit-tree` + `git tag`) before
  restoring (AGENTS.md → Shared-repo git safety).
- Committing to local `main`, or landing anything except through a PR.
- Squash merges — they destroy the per-commit `Agent-*` trailers
  (repo-level squash is disabled server-side; the merge-commit method is
  the standard, step 6).
- Workers pushing, opening/merging PRs, deploying, or soliciting an
  ask-prompt — anything, anywhere, at all.
