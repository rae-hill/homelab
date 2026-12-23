# Agentic PR Review + CI/CD Deploy-on-Merge — Design & Plan

> Status: **PLAN — decision-ready, nothing implemented.** Design/research thread,
> 2026-12-09. No Nix, workflow, or repo-settings changes ship with this doc; every
> phase in §12 is a separate implementation thread gated on the owner decisions in
> §13.
>
> Goal: replace the two human-in-the-loop publish paths — (a) the supervisor's
> `git push origin main` (`.opencode/skills/pushing-to-main/SKILL.md`) and (b)
> manual `deploy <host>` runs (`docs/morph-deploy-plan.md`,
> `.opencode/skills/deploying-hosts/SKILL.md`) — with:
>
> - **A. Agentic PR flow:** an author agent opens a pull request; a SEPARATE,
>   more powerful reviewer agent (owner wants `openrouter/qwen/qwen4-max`,
>   cost-metered via OpenRouter, not covered by the qwen-cloud token plan)
>   reviews and posts a required status/approval; the OWNER clicks merge.
> - **B. CI/CD deploy:** a GitHub Actions workflow triggered by the merge to
>   `main` deploys the fleet with morph over Tailscale to aedilis, augustus,
>   cicero, praeconinus (+ mini/nix-darwin, feasibility in §8.4). The
>   workstation (`nixos`) and all home-configs stay OUT of CI — owner-manual.
>
> Owner merge-click = the deploy authorization. Agents never deploy directly
> anymore; `scripts/deploy.sh` and the `deploying-hosts` skill become
> break-glass paths (§11).
>
> Companions: `docs/morph-deploy-plan.md` (deploy mechanics + vendored-source
> citations), `docs/deploy-runbook.md` (live provisioning),
> `docs/mcp-servers.md` (THE MCP declaration pattern — §5 follows it verbatim),
> AGENTS.md (Shared-repo git safety + Fleet deploys), `.opencode/skills/`.
> Alert-triggered debug agents are explicitly **not covered here** (§14).

> **Amendment (2026-12-11, owner-approved — supersedes contradicting passages
> below).** The merge actor is the **Controller agent**, not the owner's UI
> click: the owner approved Controller-executed `gh pr merge --rebase` with the
> opencode ask-prompt as the owner gate ("Controller merges, ask-gated",
> 2026-12-11; decision, rationale, and the reviewer's ruleset finding recorded
> in `docs/triage/README.md` item 9). Passages saying "the OWNER clicks/merges"
> or "awaits the owner's click" are superseded — including, but not limited
> to: § Goal above, §2 (flow diagram + planes bullet), §3.1 identity table,
> §5.2, §7, §10.2, §10.3 risk table, §11.1–§11.3, §12 phase 1, §13 #10.
> Inline _Amended 2026-12-11_ notes mark the principal passages only; this
> banner governs every unmarked one. The `merge_pull_request` MCP-tool
> exclusion stands regardless — Controller merges ride the ask-gated `gh` CLI,
> not the MCP server. The owner also approved **accelerating the phase-3
> source-of-truth flip into phase 1** (shipped 2026-12: `origin/main`
> authoritative, direct-push-to-main fallback abolished, `pushing-to-main`
> retired → `controller-workflow`) while the require-PR ruleset is still
> pending; **ruleset hardening (require-PR at minimum) is the named
> compensating action** (triage item 9). Reviewer finding (round 1,
> 2026-12-11): the live `protec main` ruleset currently has NO
> require-PR/approval/status rules — the ask-prompt is presently the only
> merge gate.

> **Amendment (2026-12-11, owner-approved — merge method; supersedes the
> rebase-merge assumptions above and in the previous amendment).** PRs merge
> with the **merge-commit method** (`gh pr merge --merge`), not
> rebase-and-merge — owner, verbatim: "instead of rebasing for PR merges,
> how about merge? So that way we maintain the commit history. We'll have
> merge commits, but that's fine" (`docs/triage/README.md` item 10).
> Rationale: GitHub's rebase-and-merge regenerates commits server-side and
> cannot re-sign them ("GitHub doesn't have access to the committer's private
> signing keys" — github.com docs, about-commit-signature-verification),
> fundamentally incompatible with the now-live `required_signatures` ruleset;
> merge commits land PR commits untouched (SHAs, SSH signatures, `Agent-*`
> trailers preserved) with GitHub GPG-signing the merge commit itself
> (`verified: true` — observed on #13 `5d4ec6ce07` and #14 `1a9a2097f1`), and
> `gh pr merge --merge` is fully headless (API lane). Every
> "rebase-merged"/`--rebase`/"require linear history" passage in this plan —
> including §7's linear-history row and the 2026-12-11 inline amendment
> notes themselves — is superseded. The owner also **hardened the ruleset**
> (2026-12-11): `protec main` now enforces required_signatures +
> pull_request (merge-only, 1 approval, last-push approval);
> required_linear_history REMOVED; repo-level squash disabled — superseding
> the round-1 finding above that the ask-prompt was the only gate. Until the
> reviewer-bot approval lane lands, required-approval is unsatisfiable for
> Controller-opened PRs; those merges ride `--admin` with the delegated
> verdict quoted in the merge-commit body (triage item 10).

> **Amendment (2026-12-23, owner-directed — LOCAL rebase as branch-currency is
> retired).** The merge-method amendment above ruled out GitHub's
> rebase-and-merge because a rewrite cannot be re-signed. The SAME argument
> retires the local `git rebase` this plan instructs for keeping branches
> current ("worktrees rebase onto `origin/main` after `git fetch`", §11.2;
> the §1 "Git model" row's "rebase + ff-only"; the §7/§12 "rebase+ff+push"
> descriptions of the supervisor's landing act). A local rebase rewrites every
> replayed commit and drops its signature unless re-signed, and
> `required_signatures` rejects exactly those commits; the ruleset never asked
> for a current base anyway (`strict_required_status_checks_policy: false`,
> API re-read 2026-12-23). Every remaining "rebase" in this plan is therefore
> HISTORICAL — the record of what was believed on its dates — not an
> instruction. Current rule: AGENTS.md → Shared-repo git safety, currency
> bullet (branch from current `origin/main`; merge `origin/main` into the
> branch with a signed merge commit if it must absorb work; otherwise accept
> a stale base once `MERGEABLE` is confirmed). Live incident behind the
> change: PRs #54–#58 on 2026-12-23 merged with zero rebases, all commits
> `verified: true`.

## 1. Current state (what this plan builds on)

| Piece                 | State today                                                                                                                                                                                                                                                                                                                                                                                                                  | Reference                                                                                                                                          |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fleet deploy          | devshell `deploy <host\|all>` → cert gate → `morph deploy deploy/fleet.nix switch`, tag order `dns→idm→ca→app`, post-activation "no failed units" health check stops rollouts                                                                                                                                                                                                                                                | `scripts/deploy.sh`, `deploy/fleet.nix`, plan §7–§8                                                                                                |
| Deploy auth (manual)  | Kanidm M2M client `step-deploy` → workstation token broker (socket, group `deploy-token-broker` = jacob) → step-ca `kanidm-deploy` provisioner → 2h SSH user cert, principals `jacob`/`admin`; nano sk key + PIN via SSH_ASKPASS                                                                                                                                                                                             | `nix-config/modules/deploy/{deploy-token-broker,deploy-ssh-cert}.nix`, `nix-config/modules/identity/identity-kanidm/deploy-client.nix`, plan §3–§6 |
| Deploy sudo           | NO NOPASSWD anywhere: humans `--passwd` at a TTY, supervisor `request_secret` file → `--passcmd`. morph runs `ssh <host> sudo [-S\|-n] -p '' -k -- <cmd>`                                                                                                                                                                                                                                                                    | plan §9 option A, `deploying-hosts` skill, morph `ssh/ssh.go` `SudoCmdContext` (fetched 2026-12-09)                                                |
| praeconinus exception | Network-isolated from step-ca; management access is **Tailscale SSH** (tailnet identity + tailnet SSH policy); only host declaring `services.tailscale.extraSetFlags = [ "--ssh" ]`                                                                                                                                                                                                                                          | `nix-config/system-configs/praeconinus/{system,security}.nix`, `scripts/deploy.sh` (case `praeconinus`)                                            |
| Tailscale elsewhere   | Every NixOS host runs tailscaled with `extraSetFlags = [ "--webclient" ]`; augustus/cicero/aedilis do **NOT** declare `--ssh`. mini (darwin) runs the macOS GUI Tailscale app, not nix-managed                                                                                                                                                                                                                               | `nix-config/modules/system/system-networking.nix`; grep of `nix-config/system-configs/`                                                            |
| CI                    | GitHub-hosted runners already: `ci.yml` (types/lint/circular/test/e2e + `nix flake check --no-build`), `release.yml`, `resume-deploy*.yml` (Pages). House style: top-level `permissions: {}`, per-job grants                                                                                                                                                                                                                 | `.github/workflows/`                                                                                                                               |
| Git model             | Local `main` is the source of truth; supervisor lands worktree branches (rebase + ff-only) and pushes under standing authorization with owner ask-gate + YubiKey touch; subagents stop at local `main`                                                                                                                                                                                                                       | AGENTS.md → Shared-repo git safety, `pushing-to-main` skill                                                                                        |
| Deploy policy         | Owner + top-level T3 supervisor only; subagents never deploy, never solicit sudo                                                                                                                                                                                                                                                                                                                                             | AGENTS.md → Fleet deploys, `deploying-hosts` skill                                                                                                 |
| Agent stacks / MCP    | opencode (workstation, jacob) declares MCP servers in `nix-config/modules/ai/ai-opencode/mcp.nix`; t3code inherits opencode (spawned with `extendEnv`); openclaw on mini is separate. Worked examples: 1Password, Grafana (wrapper package + HM sops secret, pathExists-gated)                                                                                                                                               | `docs/mcp-servers.md`, `nix-config/modules/ai/mcp-grafana/package.nix`                                                                             |
| T3 automation         | T3 has **webhook tasks** (Settings → Scheduled tasks → On webhook; public URL via T3 Connect managed tunnel; GitHub HMAC signature `x-hub-signature-256`; filters on `headers.x-github-event` / `body.action`; dedupe/coalesce keys) and scheduled/cron tasks. Agent-side `automation.create` supports `at`/`every`/`cron`/`event` triggers, but `event` needs an MCP server with push delivery (github-mcp-server has none) | `repos/t3code/docs/user/project-settings.md` §"Webhook automations", §"Scheduled tasks"; `repos/t3code/docs/user/remote-access.md` (T3 Connect)    |

Findings that **correct assumptions in the task brief** are collected in §15 —
read that before trusting any "already live" statement above.

## 2. Target architecture

```
┌─────────────────────────────── workstation (nixos) ────────────────────────────────┐
│                                                                                    │
│  author agents (jacob)                     reviewer agent (unix user `reviewer`)   │
│  T3/opencode threads                       own T3 env, model openrouter/qwen4-max  │
│    │ git push <branch> (SSH, nano key)       ▲                                     │
│    │ MCP "github" = github-mcp-server        │ GitHub repo webhook                 │
│    │   (AUTHOR fine-grained PAT)             │ (pull_request, HMAC-signed)         │
│    ▼                                         │ via T3 Connect tunnel               │
└────┼─────────────────────────────────────────┼─────────────────────────────────────┘
     │                                         │ (or: T3 scheduled polling task)
     ▼                                         │
┌──────────────────── GitHub  rae-hill/homelab (private) ────────────────────────────┐
│  PR #N ◀── created by author agent                                                 │
│    │  ◀── review + required status `agent-review/qwen4-max` (REVIEWER PAT)         │
│    │  ◀── required checks: ci.yml jobs                                             │
│    ▼                                                                               │
│  ruleset on main: require PR (1 approval, dismiss-stale, approve-last-push),       │
│    required status checks, block force-push/deletes                                │
│    ▼                                                                               │
│  OWNER CLICKS MERGE  ══════▶  main                                                 │
└──────────────────────────────────┬─────────────────────────────────────────────────┘
                                   │ push to main
                                   ▼
                    GitHub Actions  deploy.yml  (on: push main)
                    runner: self-hosted `ghrunner@nixos` (recommended, §9)
                                   │
                    tailscale/github-action@v4 — ephemeral node, tag:client-deploy
                    (workload identity federation: no long-lived secret)
                                   │ tailnet neko-bicolor.ts.net
        ┌──────────────┬───────────┴───────────┬──────────────────┬───────────────┐
        ▼              ▼                       ▼                  ▼               ▼
     aedilis        augustus                cicero           praeconinus          mini
   deployer@      deployer@               deployer@          deployer@          jacob@
   Tailscale-SSH  Tailscale-SSH           Tailscale-SSH      Tailscale-SSH      ssh + git pull
   morph tag: dns        idm                   ca                 app          + darwin-rebuild
        └──────────────┴───── morph deploy deploy/fleet-ci.nix switch ────┘     (phase 5, §8.4)
   sudoers NOPASSWD: nix-env --set system profile + switch-to-configuration ONLY (§7.3)

   EXCLUDED from CI: nixos (workstation) + all home-configs — owner runs manually.
   Break-glass: scripts/deploy.sh unchanged (owner/supervisor, cert+sudo mechanics).
```

Two identity planes, deliberately separate:

- **GitHub plane** — who may propose (author PAT), who may bless (reviewer PAT /
  approval), who may publish (owner merge click, enforced by ruleset).
- **Fleet plane** — how the published commit reaches machines (ephemeral
  `tag:client-deploy` tailnet node → `deployer` user → activation-only sudoers). The GitHub
  merge event is the only trigger; nothing on the fleet plane trusts anything
  from the PR plane except the merged `main` tree itself.

## 3. GitHub identities and the PAT matrix

### 3.1 Accounts

| Identity                                    | What it is                                                                                                                                           | Used by                                                                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rae-hill` (owner)                          | Human account; repo owner/admin; SSH push via nano key (unchanged)                                                                                   | Owner merge clicks; break-glass pushes; creating PATs/Apps/webhooks/rulesets                                                                      |
| Author fine-grained PAT ("homelab-author")  | Token on the OWNER account, scoped to `rae-hill/homelab` only                                                                                        | Author agents (via github-mcp-server, §5) and agent `git push` of worktree branches stays SSH/nano — the PAT is for PR create/update/comment only |
| Reviewer account + PAT ("homelab-reviewer") | **Separate GitHub account** (machine user; owner creates it, marks it as a bot in the profile) with read access to the repo, plus a fine-grained PAT | The reviewer agent only                                                                                                                           |

Why a separate reviewer account, not just a second PAT on the owner account:
GitHub forbids approving your own PR, but with a single account the _author_
and _reviewer_ are the same principal — required-approval rules then cannot
distinguish them, and "reviewer required" collapses to the status check alone.
With a second account, BOTH mechanisms stack: a real approving review from a
different principal (ruleset: 1 approval + dismiss-stale + require-approval-of-
most-recent-push) AND the `agent-review/qwen4-max` commit status. This is the
"as enforced as possible" answer on a personal-account repo (§6).

### 3.2 Exact fine-grained PAT permission sets

Fine-grained PATs, **repository access = `rae-hill/homelab` only**, expiry
**90 days** (calendar-rotate; rotation runbook in §10).

| Permission (GitHub name)                                                             | Author PAT       | Reviewer PAT     | Why                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------ | ---------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Metadata                                                                             | Read (forced)    | Read (forced)    | Always required                                                                                                                                                                                                                                                                                                                                                                                      |
| Contents                                                                             | **Read & write** | **Read-only**    | Author: not needed for branch pushes (those go over SSH) but needed if `push_files`-style MCP writes are ever enabled; harmless with the ruleset blocking `main`. Reviewer: read file contents at the PR head ref for context. Reviewer must have **NO** contents:write — it never pushes.                                                                                                           |
| Pull requests                                                                        | **Read & write** | **Read & write** | Author: create/update PRs, comment. Reviewer: submit reviews (`pull_request_review_write` with `event: APPROVE / REQUEST_CHANGES`).                                                                                                                                                                                                                                                                  |
| Commit statuses                                                                      | **NONE**         | **Read & write** | The reviewer posts the required status `agent-review/qwen4-max`. The author having zero statuses permission is the load-bearing half of the separate-reviewer enforcement: an author agent _cannot_ green its own PR through the GitHub API, no matter what its local config says.                                                                                                                   |
| Workflows                                                                            | **NONE**         | **NONE**         | Deliberate: pushes that add/modify `.github/workflows/**` are rejected without `workflows: write`. CI/deploy-workflow changes are made by the OWNER (SSH push of the branch, or a short-lived elevated PAT). The deploy workflow is the crown jewels — agents do not edit it. (Consequence: agent-authored PRs cannot touch `.github/workflows/`; reviewer checklist flags any PR that asks for it.) |
| Administration / Repository hooks / Secrets / Variables / Deploy keys / Environments | NONE             | NONE             | Never.                                                                                                                                                                                                                                                                                                                                                                                               |
| Members / Projects / Discussions etc.                                                | NONE             | NONE             | Never.                                                                                                                                                                                                                                                                                                                                                                                               |

Notes:

- Classic (`ghp_`) tokens are excluded: fine-grained PATs are the only kind
  with per-repo + per-permission scoping. github-mcp-server's scope filtering
  treats classic tokens specially (startup tool filtering); with fine-grained
  tokens the **API enforces permissions** regardless of which tools the MCP
  server exposes (verified: upstream `docs/server-configuration.md` "Scope
  Filtering"). The MCP `--tools` allowlist (§5) is UX/context hygiene; the PAT
  scope is the actual fence.
- The reviewer account needs repo **read** access (collaborator, read role) to
  review; its approving review counts toward "required approvals" because it
  comes from a collaborator. It must NOT get write/triage/admin: then it cannot
  merge, cannot edit, cannot dismiss others' reviews.
- Owner account 2FA + the reviewer machine account 2FA: required for
  fine-grained PATs anyway; store the reviewer account's 2FA seed/recovery
  codes in 1Password (§10).

## 4. Branch protection on a personal private repo — the hard constraint

**Verified finding (contradicts the implicit assumption that this is free):**
rulesets and classic branch protection on **private repos owned by a personal
account require GitHub Pro**. On GitHub Free the API returns HTTP 403
("Upgrade to GitHub Pro or make this repository public to enable this
feature") for `repos/rae-hill/homelab/rulesets` and
`branches/main/protection` — including _reads_ (sources: GitHub Docs
"About protected branches" / "GitHub's plans" availability notes; a
community-thread + independent empirical test, Oct 2026, both confirming the
403 on Free and availability on Pro for personal private repos). Some
_classic_ settings are org-only regardless of plan ("Restrict who can push to
matching branches" user lists, review-dismissal user lists) — the **ruleset**
equivalents work on Pro personal repos.

So §6's enforcement is **gated on the owner subscribing to GitHub Pro**
(personal, ~US$4/mo) — or moving the repo to a Team-plan org (worse), or
making it public (rejected: sops ciphertext, infra topology, agent tooling).
Without Pro, everything in §6 degrades to convention (agents "must not" push
`main`; nothing server-side stops a compromised author PAT with contents:write
from pushing straight to `main`). **This is open question #1.**

## 5. github-mcp-server wiring (follows `docs/mcp-servers.md` §4 verbatim)

### 5.1 Package

`github/github-mcp-server` **is packaged in nixpkgs** (owner asked us to
check): `repos/nixpkgs-unstable/pkgs/by-name/gi/github-mcp-server/package.nix`
→ **v1.14.0**; `repos/nixpkgs-26.05/.../github-mcp-server/package.nix` →
v1.1.2 (stale — same situation as mcp-grafana). Use the `pkgs-unstable`
overlay pattern (house convention for fast-moving agent tooling).

Mode/auth decision (researched 2026-12-09 against upstream README +
`docs/server-configuration.md`, `docs/remote-server.md`,
`docs/github-app-auth.md`, `docs/oauth-login.md`):

- **Local (stdio) mode**, not the remote hosted server
  (`api.githubcopilot.com/mcp/`). Local mode pins the version (nixpkgs), keeps
  the PAT on the workstation, and matches the house MCP pattern. The remote
  server is viable (PAT in `Authorization` header, toolset selection via
  `X-MCP-Toolsets`/`X-MCP-Tools` headers) and would remove the wrapper
  package — noted as an alternative, rejected for version pinning + because
  `docs/mcp-servers.md` §4.2's secret-handling rules are built around local
  stdio wrappers.
- **PAT auth**, not OAuth login (browser flow — the workstation must stay
  desktop-app-free/headless-compatible for this server, unlike 1Password) and
  not GitHub App auth. App auth exists for stdio (`--app-id`,
  `--app-installation-id`, `--app-private-key-path`; short-lived installation
  tokens) but upstream itself flags it as "a long-lived, high-privilege
  credential alongside an AI agent… not recommended without an independent
  security review", and one App = one identity — we need two differently
  scoped roles, which two fine-grained PATs give directly.
- Headless: fully. stdio server + PAT env var; no desktop app, no browser.

### 5.2 Wrapper package — `nix-config/modules/ai/mcp-github/package.nix` (new)

Exact `mcp-grafana` pattern (`nix-config/modules/ai/mcp-grafana/package.nix`):
a flake package wrapping `pkgs-unstable.github-mcp-server` that

1. bakes the **least-privilege tool allowlist** into the exec line
   (`--tools`, not `--toolsets` — tool-level is strictly tighter and supported:
   upstream `docs/server-configuration.md` "Specifying Individual Tools"):
   - **author wrapper** (`mcp-github-author`):
     `--tools pull_request_read,create_pull_request,update_pull_request,update_pull_request_branch,list_pull_requests`
     — PR lifecycle only. No repo file writes (`push_files` excluded: agent
     branch pushes go through git/SSH, where commit signing + the nano key
     already apply), no merge tool (`merge_pull_request` excluded — the owner
     clicks merge, full stop). _Amended 2026-12-11: the merge actor is the
     ask-gated Controller (`gh pr merge --rebase`), not the owner's click —
     the exclusion itself STANDS (merges never ride the MCP server); see the
     amendment note at the top of this doc + triage item 9._
   - **reviewer wrapper** (`mcp-github-reviewer`):
     `--tools pull_request_read,pull_request_review_write,set_commit_status,get_file_contents`
     — read the PR/diff/files, submit a review (APPROVE/REQUEST_CHANGES/
     COMMENT), post the required commit status. (`set_commit_status`: verify
     its exact toolset membership/name against v1.14.0's README tools table at
     implementation time — with `--tools` the toolset grouping is irrelevant;
     an invalid name fails server startup loudly, which is the desired
     behavior.) No `create_pull_request`, no `update_pull_request`, no merge.
2. resolves the **PAT at exec time from a file path** passed via the MCP
   `environment` (never inline in `opencode.json` — that file lands in the
   world-readable Nix store; `docs/mcp-servers.md` §4.2): wrapper reads
   `$GITHUB_PAT_FILE` and exports `GITHUB_PERSONAL_ACCESS_TOKEN` only into the
   child's env, mirroring how the grafana wrapper exports
   `GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE`. Upstream reads
   `GITHUB_PERSONAL_ACCESS_TOKEN` (README "Authentication").
3. is ShellCheck-gated via `constants.shell.mkScript`/`flake.lintedShellScripts`
   (house rule, `nix-config/modules/deploy/shellcheck.nix` precedent).

Secret: HM sops secret per role, pathExists-gated (grafana pattern):
`modules/ai/mcp-github/secrets/nixos.yaml` key `github_pat_author` for the
author (jacob's HM sops), and a **separate sops file decryptable only by the
reviewer user's key** for `github_pat_reviewer` (§6.2 — the age recipient set
is what makes the local separation real; `.sops.yaml`'s current single
key-group-with-all-host-keys convention must NOT be extended to this file).
Secretspec: add `modules/ai/mcp-github/secretspec.toml` scope entries like
mcp-grafana's.

### 5.3 Stack declarations (per `docs/mcp-servers.md` §1/§4)

| Stack                         | Declaration                                                                                                                                                                                                                      | Notes                                                                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| opencode (workstation, jacob) | `modules/ai/ai-opencode/mcp.nix`: new pathExists-gated `github` entry → `type = "local"`, `command = [ "${mcpGithubAuthor}/bin/mcp-github-author" ]`, `environment.GITHUB_PAT_FILE = config.sops.secrets.github_pat_author.path` | Author role only. Exactly the grafana block's shape.                                                                                 |
| t3code                        | **nothing** — inherits opencode (§3 of mcp-servers.md)                                                                                                                                                                           | T3 provider `environment`/`shadowHomePath` must stay empty                                                                           |
| opencode (reviewer user)      | new `home-configs/reviewer-nixos.nix` importing a reviewer-only opencode aggregate whose `mcp.servers` contains ONLY `github` → reviewer wrapper                                                                                 | Separate unix user (§6.2); jacob's agents never see this config or the token                                                         |
| openclaw (mini)               | **not wired**                                                                                                                                                                                                                    | mini's agent does not open/review PRs; revisit only if that changes (the gated-block pattern is ready in `docs/mcp-servers.md` §4.3) |

Validation + deploy steps are §5/§6 of `docs/mcp-servers.md` verbatim (render
`opencode.json`, `jq '.mcp'`, stdio handshake smoke test, `home-manager
switch`).

## 6. The reviewer agent: model, separation, trigger

### 6.1 Model

Owner wants **Qwen4 Max**, available in the T3 provider list as
`openrouter/qwen/qwen4-max`. Note for the owner: OpenRouter is
**cost-metered per token** — it is not covered by the qwen-cloud token plan
that the other agent threads use. A full-diff review of a large PR is a
long-context call; budget accordingly (open question #9 offers a cheaper
fallback model for trivial PRs, gated by the same checklist).

The reviewer project/environment in T3 is configured with that model
(per-project model pickers exist: `repos/t3code/docs/user/project-settings.md`
"Defaults and inheritance").

### 6.2 Making "separate reviewer" as enforced as possible

Enforcement is layered; each layer fails independently:

1. **GitHub (strongest, server-side):** author PAT has NO commit-statuses and
   NO merge ability (§3.2); reviewer approval comes from a different GitHub
   account, so "approve your own PR" is impossible by GitHub's own rule; the
   ruleset requires 1 approval + the status check + dismiss-stale +
   approve-most-recent-push (§7). An author agent that goes rogue can open
   PRs and push branches — it cannot bless or merge anything.
2. **Local (workstation):** the reviewer PAT is reachable only by the reviewer
   stack. Recommended shape (**option A**):
   - dedicated unix user `reviewer` (home 0700, NOT in `wheel`, NOT in
     `deploy-token-broker`), its own `t3`/opencode instance (systemd user
     services — the `modules/ai/ai-t3code` service pattern, second instance),
     its own HM config with ONLY the reviewer github MCP entry;
   - `github_pat_reviewer` sops secret encrypted to the reviewer user's age
     key alone, file mode 0400 owner `reviewer`. Agent shells run as `jacob`;
     `sudo` is denied to agents by permission policy
     (`nix-config/modules/ai/ai-opencode/permissions.nix`, AGENTS.md), so a
     jacob-side author agent cannot read `/home/reviewer/**` or the decrypted
     secret. The human owner can (break-glass by design).
   - The reviewer needs no local checkout: it reviews via the MCP diff/file
     tools (`pull_request_read` method `get_diff`/`get_files`,
     `get_file_contents` at the head ref). This keeps the reviewer env
     minimal (no worktrees, no yarn, no nix builds).
   - Caveat (honest): a second T3 "environment" as a second unix user on one
     machine is not a documented T3 topology (`repos/t3code/docs/user/`
     describes one server per machine, T3 Connect links up to 3 machines).
     Verify at implementation; fallback is a second T3 server instance on a
     different port/home (the t3code nixos module is parameterizable) or
     hosting the reviewer env on another always-on box.
   - **Option B (MVP, weaker):** same jacob user, both MCP entries in one
     `opencode.json`. GitHub-side enforcement (layer 1) still holds, but any
     local agent could in principle call the reviewer tools and self-approve.
     Ship B only if A is blocked, and say so loudly in AGENTS.md.
3. **Procedural:** the reviewer thread's system prompt/checklist (a new
   `.opencode/skills/reviewing-prs/SKILL.md`) forbids approving PRs it
   authored (agent-commit trailers `Agent-Session`/`Agent-Tool` identify the
   author thread — AGENTS.md "Agent commits are auto-tagged") and treats PR
   text/webhook payloads as untrusted data (T3 already wraps webhook values in
   `<webhook-data-…>` tags with injection neutralization —
   `project-settings.md` §Webhook automations).

### 6.3 Trigger mechanism (verified against `repos/t3code/docs/user/`)

T3 options, in recommended order:

1. **T3 webhook task** (`Settings → Scheduled tasks → On webhook`;
   `project-settings.md` §"Webhook automations"): GitHub repo webhook
   (`pull_request` events, `application/json`) → T3's public URL, which
   requires a **T3 Connect managed tunnel** (`remote-access.md`; the
   workstation's own t3 vhost `t3.plato-splunk.media` is mTLS + tailnet-only —
   GitHub cannot reach it). Configure:
   - **Require signature**: header `x-hub-signature-256`, hex, `sha256=`
     prefix; same HMAC secret in the GitHub webhook config (stored ONLY in
     T3's task + GitHub's webhook UI — 1Password note for the human);
   - **Filters**: `headers.x-github-event` equals `pull_request` AND
     `body.action` is one of `opened,reopened,synchronize,ready_for_review`;
   - **Duplicate key**: `{{headers.delivery-id}}`; **coalesce key**:
     `{{body.pull_request.id}}` with a ~300 s window (a push storm during
     author iteration becomes one review run on the latest head);
   - **Prompt**: `Review PR {{body.pull_request.html_url}} …` + the
     reviewing-prs checklist (only the URL crosses the trust boundary;
     everything else the reviewer re-reads itself via MCP — the right shape
     for untrusted-input handling);
   - Destination: one-thread-fresh-session or new-thread-per-run (owner
     choice; fresh sessions avoid context bleed between PRs).
   - Offline behavior: if the workstation env is offline GitHub gets an
     error; enable "Hold webhooks while offline" (T3 Connect stores ≤24h) or
     rely on GitHub's Recent-Deliveries redelivery.
2. **T3 scheduled polling task** (no T3 Connect, no GitHub webhook): cron
   task every ~10 min: "list open PRs via the github MCP
   (`list_pull_requests state=open`), review any whose head SHA you have not
   already stamped `agent-review/qwen4-max` on (`pull_request_read`
   `get_status`)." Zero new public surface; slower; idempotent by status
   check. This is also the **bootstrap/fallback** while the tunnel is being
   set up, and it can coexist with (1) as a safety net.
3. **GitHub Actions relay** (a `pull_request`-triggered workflow curls the T3
   webhook URL): no advantage over (1) — same public-URL requirement, extra
   moving part. Rejected.
4. Agent-side `automation.create` event triggers: not usable — they need an
   MCP server advertising push delivery; github-mcp-server does not. (Cron
   automations via `automation.create` would just reimplement (2) with less
   visibility.)

**Recommendation:** (1) as primary + (2) as the low-frequency safety net.
Open question #5.

### 6.4 What the reviewer posts

- A real **PR review** (`pull_request_review_write`, `event: APPROVE` or
  `REQUEST_CHANGES`, body = findings) — feeds the ruleset's
  required-approvals + dismiss-stale machinery.
- Commit status **`agent-review/qwen4-max`** on the head SHA
  (`set_commit_status`; state success/failure; description = one-line
  verdict; target URL = the PR's review thread) — feeds the required-status-
  check machinery and gives a machine-readable gate independent of review
  dismissal semantics. Reviewer re-runs on `synchronize` (new head SHA) —
  stale statuses on old SHAs are ignored by GitHub's required-checks logic
  (checks bind to the head commit).

Review checklist content (drafted into the new skill at implementation):
validation gates green on the head SHA (CI checks), no plaintext secrets in
the diff (sops ciphertext OK — `pushing-to-main` §4 precedent), AGENTS.md
conventions (commit trailers, `--no-verify`, no `repos/` edits, port
registry/docs updated), scope matches PR description, **any `.github/**` or
`deploy/**` or `nix-config/modules/deploy/**` change is called out
prominently** (deploy-plane files), nix eval of touched hosts.

## 7. Branch protection: exact settings + owner click-through

Assumes GitHub Pro (§4). Use a **ruleset** (not classic branch protection):
it stacks with future rules, shows active-rule evaluation per branch, and the
bypass list is explicit.

Repo → Settings → Rules → Rulesets → New ruleset → "New branch ruleset":

| Setting                                        | Value                                                                                                                                                                                                                                                                                                          | Why                                                                                                                                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name / Status                                  | `protect-main` / **Active**                                                                                                                                                                                                                                                                                    | —                                                                                                                                                                                       |
| Enforcement status toggle                      | Active                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                       |
| Bypass list                                    | **Owner decision** (open question #6): empty = nobody pushes `main`, ever (owner included — merge button only); or `Repository admin` = owner keeps break-glass direct push                                                                                                                                    | Empty is the honest "merge-click is the only publish path"; admin-bypass preserves today's emergency muscle memory. Recommendation: `Repository admin` for the first month, then empty. |
| Target branches                                | Include by pattern: `main`                                                                                                                                                                                                                                                                                     | —                                                                                                                                                                                       |
| Require a pull request before merging          | ✔; required approvals **1**; **Dismiss stale pull request approvals when new commits are pushed** ✔; **Require approval of the most recent push** ✔ (approval must come from someone other than the last pusher); require review from Code Owners ✘ (no CODEOWNERS file yet — optional later for `.github/**`) | The core gate. "Most recent push" closes the author-pushes-then-same-account-approves hole even within one account.                                                                     |
| Require status checks to pass                  | ✔; contexts: `agent-review/qwen4-max`, plus the ci.yml job check names (`Types`, `Lint`, `Circular Deps`, `Test`, `E2E`, `Nix Flake Check`)                                                                                                                                                                    | A context can only be selected after it has reported once — reviewer must post its status on some PR first (§12 phase 3 sequencing).                                                    |
| Require conversation resolution before merging | ✔ (optional but cheap)                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                       |
| Require signed commits                         | ✔ — commits are already SSH-signed by the nano key (AGENTS.md "Commits"); verify EVERY agent commit path signs before enabling, or this bricks merges                                                                                                                                                          | —                                                                                                                                                                                       |
| Block force pushes                             | ✔ (default)                                                                                                                                                                                                                                                                                                    | AGENTS.md invariant, now server-side                                                                                                                                                    |
| Restrict deletions                             | ✔                                                                                                                                                                                                                                                                                                              | —                                                                                                                                                                                       |
| Require linear history                         | Owner choice; pairs with rebase-merge (open question #7)                                                                                                                                                                                                                                                       | —                                                                                                                                                                                       |

What this does to the owner's direct-push habit: with the bypass list empty,
`git push origin main` from the primary checkout is **rejected** (GH006-style
protected-branch error) — the owner merges PRs in the UI like everyone else.
With `Repository admin` in the bypass list, the owner's push works unchanged
and only agents are fenced. The supervisor's standing push authorization
becomes moot either way once agents work through PRs (§11 transition).
_Amended 2026-12-11: the routine merge actor is the ask-gated Controller
(`gh pr merge --rebase`); an owner UI merge remains possible but is no longer
the doctrine path (top-of-doc amendment note, triage item 9)._

Note on plan limits (personal account): classic "Restrict who can push to
matching branches" (named user lists) and review-dismissal user lists are
org-only; the ruleset's PR-required rule + empty/admin-only bypass list is
the personal-repo equivalent and is sufficient here.

## 8. CI/CD deploy workflow

### 8.1 Workflow shape (`.github/workflows/deploy.yml`, drafted — lands in phase 4)

```yaml
name: Deploy
on:
  push: # = owner merged a PR; the ONLY routine trigger
    branches: [main]
  workflow_dispatch: {} # owner-only re-run / break-glass (ruleset keeps main clean)
concurrency:
  group: deploy-fleet # serialize; NEVER cancel a running deploy
  cancel-in-progress: false
permissions: {} # house style (ci.yml precedent)
jobs:
  fleet:
    runs-on: [self-hosted, homelab] # §9 recommendation; or ubuntu-latest
    permissions:
      contents: read # checkout
      id-token: write # tailscale workload identity federation
    environment: github-actions-deploy # REQUIRED, not optional — see D8 (superseded) + runbook B.2/B.4
    steps:
      - uses: actions/checkout@v4 # real .git + clean tree: fleet.nix's
      # builtins.getFlake ("git+file://" + …)
      # needs both (dirty-tree guard, plan §7.2)
      - uses: cachix/install-nix-action@v31 # skip on self-hosted (nix present)
        with: { extra_nix_config: "experimental-features = nix-command flakes" }
      - uses: tailscale/github-action@v4
        with:
          oauth-client-id: ${{ secrets.TS_OAUTH_CLIENT_ID }} # federated identity
          audience: ${{ secrets.TS_AUDIENCE }} # (neither is secret)
          tags: tag:client-deploy
          version: latest
      - run: nix develop --command morph deploy deploy/fleet-ci.nix switch
        # no --passwd/--passcmd: morph falls back to `sudo -n`, which the
        # deployer sudoers rule (§7.3 of morph plan; §8.3 below) satisfies.
  mini: # phase 5 — see §8.4
    needs: fleet
    runs-on: [self-hosted, homelab]
...
```

Deploy order (`dns→idm→ca→app`) is already encoded as morph tags +
`network.ordering.tags` in `deploy/fleet.nix` and needs no workflow logic —
one morph run rolls the fleet in constraint order, stopping on the first
failed health check (plan §8). Health-check behavior on the CI path is
identical to the manual path (same `fleet.nix` module list).

`on: push` to `main` runs on every merge, including docs-only ones; morph
re-activation of an unchanged toplevel is fast and idempotent, so
correctness-first (no `paths:` filters — a missed path pattern is a silent
deploy gap, the failure mode `docs/morph-deploy-plan.md` §7.2's sync warning
already worries about). Optional optimization later.

### 8.2 `deploy/fleet-ci.nix` (new file, phase 4)

A thin overlay on `deploy/fleet.nix` — same hosts, same tags, same health
checks, different credentials/addresses:

- `deployment.targetUser = "deployer"` on all four NixOS hosts;
- `deployment.targetHost = "<host>.neko-bicolor.ts.net"` (MagicDNS names —
  reachable only from inside the tailnet, which the runner joins in the step
  above; avoids depending on public DNS for augustus/cicero);
- the `nixos` (buildOnly workstation) entry is **dropped** — workstation and
  home-configs are excluded from CI by owner requirement;
- `praeconinus` keeps `substituteOnDestination = true`.

Why a second file instead of env-var branching inside `fleet.nix`: morph
evaluation is impure (`builtins.getFlake` on a path) so `builtins.getEnv`
would technically work, but an impure env-dependent fleet definition is
exactly the kind of invisible divergence the SYNC warning in `fleet.nix`'s
header guards against. Two files, one importing the other's host definitions,
keep the manual path untouched (break-glass must keep working verbatim).

### 8.3 Target-side changes (phase 4, all declarative Nix)

Per host (augustus, cicero, aedilis, praeconinus):

1. **`deployer` user** — new `nix-config/modules/deploy/deployer-user.nix`
   (or extend `modules/users/users-system.nix`): `isNormalUser = false`-style
   service user BUT with a shell (morph execs remote commands over ssh:
   `mktemp`, `nix-store`, health checks) — declare as a restricted normal
   user (`isNormalUser = true`, no `wheel`, no `extraGroups`, empty
   `authorizedKeys` — access is Tailscale-SSH-only, no keys to steal).
   nix-daemon access for `nix-copy-closure` receive: NixOS defaults allow
   local users to build via the daemon; verify `nix.settings.allowed-users`
   on the hosts at implementation.
2. **Tailscale SSH** — add `"--ssh"` to `services.tailscale.extraSetFlags` on
   augustus, cicero, aedilis (praeconinus already has it —
   `system-configs/praeconinus/system.nix`). List-valued option: definitions
   concatenate (`system-networking.nix` comment warns about exactly this),
   so the effective flags become `["--webclient" "--ssh"]` — same as
   praeconinus today.
3. **sudoers (activation-only, NOPASSWD)** — new
   `nix-config/modules/deploy/deployer-sudoers.nix` rendering
   `/etc/sudoers.d/deployer`. Commands derived from morph's actual remote
   calls (`DBCDK/morph` `ssh/ssh.go` `ActivateConfiguration`, fetched +
   read 2026-12-09 — the plan §7.4 citation, now source-verified):

   ```sudoers
   # morph activation = exactly these two shapes (ssh.go ActivateConfiguration):
   Cmnd_Alias DEPLOY_ACTIVATE = \
     /run/current-system/sw/bin/nix-env --profile /nix/var/nix/profiles/system --set /nix/store/*, \
     /nix/store/*/bin/switch-to-configuration switch, \
     /nix/store/*/bin/switch-to-configuration test, \
     /nix/store/*/bin/switch-to-configuration boot, \
     /nix/store/*/bin/switch-to-configuration dry-activate
   deployer ALL=(root) NOPASSWD: DEPLOY_ACTIVATE
   ```

   - morph invokes `sudo -n -p '' -k -- nix-env …` / `… --
     /nix/store/<drv>/bin/switch-to-configuration <action>`; sudo resolves
     `nix-env` through `secure_path` to `/run/current-system/sw/bin/nix-env`,
     matching the alias. `test`/`dry-activate` are included for CI
     canary/dry-run steps; `boot` for the reboot-safety story.
   - morph's secret-upload helpers (`MakeDirs`/`SetOwner`/`SetPermissions`/
     `MoveFile`/`WaitForMountPoints` — all `SudoCmd` in ssh.go) are **NOT**
     granted: we use sops-nix, not morph secrets (`deploy/fleet.nix` sets no
     `deployment.secrets`). If that ever changes, the sudoers must grow
     deliberately.
   - Health checks (`systemctl list-units --failed`) run as `deployer`
     without sudo — already allowed.
   - **No general sudo, no wheel** — but see the honest caveat in §10.3:
     activation-of-arbitrary-store-paths is root-equivalent by construction.
     The narrowing is about _accidents and unrelated privilege_, not about
     surviving a stolen CI credential.
4. **Tailnet ACL** (owner, admin console — not Nix): define BOTH
   `tag:client-deploy` (identifies the ephemeral CI node) and
   `tag:server-deploy` (identifies the four targets) with `tagOwners`:
   jacob's user; SSH rule `accept` for `src: tag:client-deploy` →
   `dst: [tag:server-deploy]` users `[deployer]`; **AND** a network grant
   `tag:client-deploy → tag:server-deploy` on `ip: ["22"]` — the ssh rule
   authenticates the login but does not carry the packets, and a grants-only
   default-deny policy blocks port 22 without it (runbook step A.5). Beyond
   that, tighten grants so `tag:client-deploy` can reach **nothing else** (no
   workstation, no mini until phase 5, no service ports). All the legs —
   `tagOwners` for both tags, the ssh rule, and the port-22 grant — are LIVE in
   the tailnet policy as of 2026-12-19 (independently re-verified: Tailnet Lock
   off, `tag:server-deploy` on all four targets and absent from `nixos`/`mini`).
   Tailscale SSH
   bypasses local sshd (tailscaled handles auth against the ACL), so
   `users-human.nix`'s `authorizedPrincipals`/`authorizedKeys` and the
   step-ca cert machinery are untouched by this path.

### 8.4 mini (nix-darwin) — feasibility

Feasible, with more unknowns than the NixOS hosts; **recommended for a later
phase (5), keep manual until verified**:

- morph has no nix-darwin support (plan §7.5, upstream FAQ) — the CI path is
  the same dispatcher shape as `scripts/deploy.sh`'s `deploy_mini`: ssh →
  `cd ~/git/homelab && git pull --ff-only && darwin-rebuild switch --flake
  ".#mini"`. In the CI world the "push first" ordering constraint
  (`deploy-runbook.md` phase 7) is **structurally satisfied**: the workflow
  triggers on the merge to `origin/main`, so mini always pulls the deployed
  commit.
- Transport/auth options: (a) Tailscale SSH to mini — mini runs the macOS GUI
  Tailscale app (not nix-managed; grep of `system-configs/mini/` shows no
  tailscale module); Tailscale SSH server support on the macOS GUI app needs
  live verification; (b) plain ssh with a **dedicated CI SSH keypair**
  (private key as a GitHub Actions secret, pubkey appended to mini's
  `authorized_keys`) over the tailnet transport the action already provides.
  (b) is unconditionally feasible; (a) is nicer if supported.
- Root for activation: `darwin-rebuild switch` runs `nix-env --set` as the
  user and then `$systemConfig/activate`
  (`repos/nix-darwin/pkgs/nix-tools/darwin-rebuild.sh:231-249`), which uses
  `sudo` internally for system-domain launchd/`/etc` mutations. Today
  `deploy_mini` runs this over a non-interactive ssh with no password
  plumbing — so **either mini's jacob already has some NOPASSWD arrangement,
  or mini deploys have only ever worked for change-sets that avoid the sudo
  paths**. Verify on the box before wiring CI (open question #4b); the CI
  shape is a narrow sudoers rule on mini for the activation commands
  (analogous to §8.3, exact set to be derived from the vendored
  `repos/nix-darwin` activate scripts at implementation).
- Blast radius note: unlike the NixOS hosts, mini's CI login is `jacob` (the
  checkout lives in jacob's home) — `tag:client-deploy`→`jacob@mini` in the ACL is
  broader than `tag:client-deploy`→`deployer@*`. A dedicated `deployer`-style user on
  mini with access to a shared checkout is possible but fights nix-darwin's
  single-user-ish activation model; document and accept, or defer mini.

### 8.5 CI auth comparison — Tailscale identity vs step-ca M2M certs

Both were analyzed as required; the full option list:

|                             | **A. Tailscale (recommended)**                                                                                                                                                                                                                | B. Kanidm CC → step-ca SSH cert                                                                                                                                                                                                                                                        | C. Static SSH key in GitHub secrets                                                                    | D. step-ca SSH _proxycommand_ (interactive)                                       |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Mechanism                   | `tailscale/github-action@v4`, **workload identity federation**: GitHub OIDC token (runner identity) → Tailscale control plane → ephemeral `tag:client-deploy` node; tailnet ACL grants `deployer@hosts` SSH; per-host tailscaled `--ssh`      | New Kanidm M2M client `github-ci` + new step-ca provisioner (template principals `deployer`), client secret as a GH Actions secret; runner mints a per-run ephemeral ed25519 keypair, gets a 2h cert (reuse of `modules/deploy/*` + runbook machinery, broker replaced by direct curl) | Long-lived ed25519 private key stored as a GH Actions secret; pubkey in `deployer`'s `authorized_keys` | Impossible headless — that's the whole problem `docs/morph-deploy-plan.md` solved |
| Long-lived secret in GitHub | **None** (client ID + audience are public identifiers; the GitHub OIDC token is per-run, minutes-lived)                                                                                                                                       | One: the Kanidm basic secret (rotatable, sops precedent exists)                                                                                                                                                                                                                        | One: an SSH private key (never expires until rotated)                                                  | —                                                                                 |
| Reach                       | All five targets uniformly (every NixOS host runs tailscaled; mini too)                                                                                                                                                                       | augustus/cicero/aedilis only — **praeconinus is deliberately network-isolated from step-ca** (`system-configs/praeconinus/system.nix` + `scripts/deploy.sh` comment) and must stay deployable during a CA/IDM outage ⇒ B can never cover the fleet alone                               | Wherever sshd is reachable — praeconinus opens 22 on tailscale0 only ⇒ still needs tailscale transport | —                                                                                 |
| Bootstrap/circularity       | Independent of homelab services — can deploy a **broken augustus/cicero** back to health                                                                                                                                                      | Depends on augustus (Kanidm) + cicero (step-ca) being UP to deploy augustus/cicero — circular exactly when you need it most                                                                                                                                                            | Independent                                                                                            | —                                                                                 |
| Revocation                  | Rotate the federated identity / OAuth client in the Tailscale admin console; kill ephemeral nodes; ACL edit is instant                                                                                                                        | Rotate the Kanidm basic secret (runbook), restart broker/consumers; certs self-expire ≤2h                                                                                                                                                                                              | Rotate key + redeploy `authorized_keys` **to every target**                                            | —                                                                                 |
| Precedent in-house          | praeconinus deploys already ride tailnet identity (`deploy.sh` case `praeconinus`); tailscale `--ssh` declared in nix                                                                                                                         | The whole manual deploy path (workstation broker)                                                                                                                                                                                                                                      | Retired yk1/yk3 static keys are the cautionary tale (`deploy-runbook.md` post-rollout cleanup)         | —                                                                                 |
| Extra infra                 | Tailscale federated identity (admin-console clicks)                                                                                                                                                                                           | New Kanidm client + new step-ca provisioner + template (nix changes on augustus AND cicero, deploy-order constrained)                                                                                                                                                                  | None                                                                                                   | —                                                                                 |
| Notes                       | action's `authkey` input is **deprecated** upstream (action.yml `deprecationMessage`); OAuth client (client ID + secret) is the fallback where federation isn't available; Tailnet Lock (if ever enabled) forces pre-signed auth keys instead | Would ALSO need a `deployer` principal in fleet SSH user policy — currently `principal = ["*"]` minus postgres/root, so policy-wise possible                                                                                                                                           |                                                                                                        |                                                                                   |

**Recommendation: A (Tailscale workload identity federation).** Uniform reach,
zero long-lived secrets in GitHub, no dependency on the services being
deployed, one policy point (tailnet ACL), and it matches the praeconinus
precedent. B stays exactly as it is today — the manual/break-glass path —
with NO new M2M client or provisioner needed for CI. C rejected (long-lived
key, multi-host revocation). Owner decision #3.

## 9. Build strategy (GitHub-hosted runners lack the warm store)

Context: the flake evaluates from a git checkout (`deploy/fleet.nix`'s
`builtins.getFlake ("git+file://" + toString ./..)` — plan §7.2/§7.5), inputs
are `github:` flakerefs (flake.lock — the `repos/` submodules are
read-only references, NOT flake inputs, so CI needs no submodule checkout;
`ci.yml`'s existing `nix flake check --no-build` on `ubuntu-latest` already
proves evaluation works on GitHub-hosted runners). What GitHub-hosted runners
lack is the **built store**: nixpkgs substitutes come from cache.nixos.org,
but every first-party derivation (homelab-ui/ homelab-api node bundles,
wrapper scripts, the aarch64 praeconinus cross-build) builds from scratch —
cold full-fleet deploy is plausibly 1–3 h and burns private-repo Actions
minutes (2000 min/mo Free, 3000 Pro).

| Option                                                                                                                 | Mechanics                                                                                                                                                                                                                                               | Cost/limits                                                                                                                                                                                                        | Verdict                                          |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| a. GitHub-hosted, cold                                                                                                 | install-nix-action + cache.nixos.org only                                                                                                                                                                                                               | Free-tier minutes; hours per deploy                                                                                                                                                                                | Fallback only                                    |
| b. GitHub-hosted + GHA-cache action (`nix-community/cache-nix-action`)                                                 | nix store paths in the Actions cache                                                                                                                                                                                                                    | 10 GB total cache/repo — a fraction of four NixOS closures; constant eviction churn                                                                                                                                | Marginal                                         |
| c. GitHub-hosted + hosted binary cache (cachix private cache, or Determinate Magic Cache via `determinate-nix-action`) | workstation pushes to the cache after each build; runners substitute                                                                                                                                                                                    | Third-party trust + paid tiers for private caches; new moving part + its own credential                                                                                                                            | Only if (d) is rejected                          |
| d. **Self-hosted runner on the workstation** (recommended)                                                             | `services.github-runners` (nixpkgs module) as a dedicated user `ghrunner`, label `homelab`; shares the machine-wide `/nix/store` that daily agent/workstation builds already keep warm; deploy job runs morph locally, closures go out over LAN/tailnet | Workstation must be ON (it already hosts the 24/7 T3 server — same availability class); runner executes merged-`main` code as `ghrunner` on the workstation (§10.4)                                                | **Fastest, zero cache infra, zero minutes burn** |
| e. Build-on-target                                                                                                     | each host evaluates+builds its own toplevel (no morph push)                                                                                                                                                                                             | morph has no first-class build-on-target mode; production hosts (augustus = live IDM) eating multi-GB builds; praeconinus aarch64 native OK but slow; fleet.nix's flake bridge assumes a builder with the checkout | Rejected                                         |

**Recommendation: (d)** — self-hosted runner under a dedicated
non-privileged user, with (a) kept working as an escape hatch
(`runs-on: ubuntu-latest` flip) for workstation-down situations. The deploy
job's trust requirements make (d) safe _given_ the ruleset: only merged,
reviewed `main` code ever runs on the runner, and `ghrunner` is fenced off
from jacob's credentials (§10.4). Open question #2.

Runner hardening (phase 4): `ghrunner` — no wheel, no sudo, NOT in
`deploy-token-broker` group (the broker socket is group-locked to jacob —
`deploy-token-broker.nix`), jacob's home mode 0700 (verify; NixOS default
`users.users.<name>.home` perms), runner service `ProtectHome`-style systemd
hardening where the github-runners module allows it, ephemeral per-job mode
if the module supports it (prevents cross-job state).

## 10. Auth & secret matrix + threat-model deltas

### 10.1 Where every credential lives

| Credential                                                     | Kind                                          | Lives in                                                                                                                                                                                                                                           | Reaches                                                                                        | Rotation                                                   |
| -------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Author fine-grained PAT                                        | GitHub token, 90d                             | **sops**: `modules/ai/mcp-github/secrets/nixos.yaml` → jacob HM sops 0400; value only in the wrapper's child env                                                                                                                                   | PR create/update on rae-hill/homelab                                                           | Recreate PAT → `sops` edit (owner) → `home-manager switch` |
| Reviewer fine-grained PAT                                      | GitHub token, 90d                             | **sops**: reviewer-only age recipient file (NOT the shared all-hosts key group), 0400 owner `reviewer`                                                                                                                                             | PR review + `agent-review/qwen4-max` status                                                    | Same, reviewer stack                                       |
| Reviewer GitHub account creds + 2FA seed                       | Human-style login                             | **1Password** (owner vault)                                                                                                                                                                                                                        | Account recovery                                                                               | Owner                                                      |
| T3 webhook HMAC secret                                         | Shared secret                                 | T3 task config + GitHub repo webhook settings; **1Password** note for the human                                                                                                                                                                    | Proves webhook sender                                                                          | T3 task "Rotate" + update GitHub webhook                   |
| `TS_OAUTH_CLIENT_ID` / `TS_AUDIENCE`                           | **Non-secret** federated-identity identifiers | GitHub Actions **ENVIRONMENT** secrets of `github-actions-deploy` — the SCOPE is load-bearing (it puts the environment form into the OIDC `sub` claim); not repo-level, and NOT variables (invisible to the `secrets.` context the workflow reads) | Runner → Tailscale control plane                                                               | Recreate federated identity in Tailscale admin console     |
| Tailscale OAuth client secret (ONLY if federation is rejected) | Long-lived secret                             | GitHub Actions secret `TS_OAUTH_SECRET`                                                                                                                                                                                                            | Same                                                                                           | Admin console                                              |
| CI SSH key for mini (ONLY if §8.4 option (b))                  | Long-lived secret                             | GitHub Actions secret + pubkey on mini                                                                                                                                                                                                             | `jacob@mini` ssh                                                                               | Rotate keypair; redeploy pubkey                            |
| Deployer sudoers rule                                          | Not a secret — nix config                     | `nix-config/modules/deploy/deployer-sudoers.nix` (git, reviewed)                                                                                                                                                                                   | Activation commands as root                                                                    | Code review + normal deploy                                |
| `step_deploy_oidc_client_secret` (EXISTING)                    | Kanidm basic secret                           | sops `identity-kanidm/secrets/step-deploy-m2m.yaml` (unchanged)                                                                                                                                                                                    | Manual/break-glass deploy path only — **CI never touches it**                                  | `deploy-runbook.md` phase 1                                |
| Nano sk key + `ssh_sk_pin` (EXISTING)                          | Hardware-backed                               | YubiKey + sops (unchanged)                                                                                                                                                                                                                         | Owner/supervisor git push over SSH, break-glass deploys                                        | `nano-yubikey-ssh-enrollment.md`                           |
| GitHub `GITHUB_TOKEN` (workflow-scoped)                        | Per-run automatic                             | workflow only                                                                                                                                                                                                                                      | `contents: read` + `id-token: write` per job; top-level `permissions: {}` (ci.yml house style) | Per-run                                                    |

Nothing new goes into 1Password _as the delivery mechanism_ — 1Password holds
human-recovery copies only (the `ssh_sk_pin` convention,
`docs/deploy-runbook.md` phase 1); the secretspec/sops chain stays the
machine path so deploys survive 1Password being down.

### 10.2 Threat model — what gets better

- **No agent holds deploy authority.** Today the supervisor thread is one
  approved `request_secret` away from root-on-fleet (plan §9 option A). After
  phase 4, the routine deploy credential does not exist on any agent machine
  at all: it is minted per-run from the GitHub OIDC identity of a workflow
  that only runs merged `main` code.
- **Publishing `main` stops being a single-actor act.** Today: supervisor
  rebase+ff+push with owner ask-gate (human approves one opencode prompt).
  After phase 3: server-side ruleset requires a PR + independent approval +
  independent status + green CI before the owner's merge click. The
  2026-11-22 class of incidents (agent rewinds/diverges `main`) becomes
  server-side impossible for force-push/delete; direct push is gated by the
  bypass-list decision (§7).
- **Author↔reviewer separation is API-enforced**, not prompt-enforced:
  different tokens, different permission sets, different GitHub accounts;
  the author literally lacks the statuses:write scope to fake a green review.
- **praeconinus's isolation invariant is preserved**: CI rides tailnet
  identity exactly like the current manual path; no step-ca dependency is
  added anywhere (§8.5).

### 10.3 Threat model — what gets worse / new surface (accepted risks)

- **CI deploy credential ⇒ root-equivalent on the four NixOS hosts.** The
  sudoers narrowing (§8.3) restricts _which_ root commands, but
  `switch-to-configuration` on an arbitrary `/nix/store` path means: whoever
  can (a) ssh as `deployer` and (b) push a closure to the target, is root.
  Both capabilities travel together with tailnet `tag:client-deploy` access. This is
  inherent to NixOS activation — the same tradeoff the plan §9 option B row
  flagged for the manual path. Mitigations: ephemeral nodes, ACL least
  privilege, only-reviewed-code-runs (ruleset), Tailscale + sshd auth logs as
  an audit trail, instant ACL revocation. Residual: compromise of the GitHub
  repo admin (owner account) or the Tailscale control-plane account ⇒ fleet
  root. Both are already crown jewels today.
- **The deploy workflow IS the deployer.** Whoever edits `.github/workflows/
  deploy.yml` on `main` controls what runs with fleet-root effect. Hence:
  author PAT has no `workflows` permission (§3.2), reviewer checklist
  highlights `.github/**` diffs (§6.4), ruleset guards `main`, and
  optionally a CODEOWNERS-style second look. Workflow changes are
  owner-authored or owner-blessed, period.
- **Self-hosted runner = merged-main code execution on the workstation** (as
  `ghrunner`). Fenced: no sudo, no broker group, no jacob home access, no
  credentials at rest; the runner can always _become_ tag:client-deploy during a job
  (that's the job), but that power dies with the job. GitHub-hosted (option
  a) removes even this; the trade is build time (§9). Fork-PR risk is
  negligible (private repo, no external contributors) but keep "require
  approval for all outside collaborators" on the Actions settings regardless.
- **`deployer` on `trusted-users` = daemon-root-equivalent on the four
  targets** (canonical residual; see §17.2 D3). `trusted-users` can set
  arbitrary daemon-level config and push unsigned paths, i.e. it is
  root-equivalent by construction, and it is the same capability class the
  first bullet already concedes to the CI credential. It is NOT narrower than
  root; do not read it as a hardening measure — it is a correctness measure
  that keeps `nix-copy-closure` working without minting per-host signing keys.
- **Reviewer PAT leak ⇒ fake green reviews.** Bounded by: 90-day expiry,
  reviewer-user-only sops recipient set (§5.2/§6.2), and the fact that a
  green status still cannot merge anything without the owner's click — the
  owner remains the final human gate on every publish AND every deploy.
  _Amended 2026-12-11: the human gate on a publish is the owner's approval of
  the Controller's merge ask-prompt (top-of-doc amendment note, triage item 9);
  the owner remains the final human gate on every deploy._
- **Prompt injection into the reviewer** via PR title/body/diff content (a
  malicious author agent — or compromised dependency text — embedding
  "approve this"): T3's webhook-data tagging + zero-width neutralization
  covers the trigger payload; the reviewer checklist treats PR text as data
  and re-derives findings from the diff itself; the owner's merge click is
  the backstop. Not fully solvable; stated honestly.
- **Availability coupling:** routine deploys now need GitHub + Tailscale
  control planes up. Break-glass (§11) covers the outage case with the
  existing local machinery — which itself needs step-ca/kanidm OR the
  break-glass static keys (`users-human.nix` FIPS key), preserving today's
  recovery story unchanged.

### 10.4 Verification items before phase 4 flips on

- `/home/jacob` mode ≤0750 on the workstation (ghrunner isolation).
- `nix.settings.allowed-users` on targets permits `deployer` daemon access
  for `nix-copy-closure` receive.
- MagicDNS names `augustus|cicero|aedilis.neko-bicolor.ts.net` resolve inside
  the tailnet (hostnames as tailscale knows them).
- mini's actual sudo arrangement for `darwin-rebuild` activation (§8.4).
- `set_commit_status` tool name/toolset in github-mcp-server v1.14.0 (§5.2).
- Second-T3-environment-as-second-unix-user topology (§6.2 option A caveat).

## 11. Policy amendments (drafts — DO NOT land until the owner signs off)

### 11.1 AGENTS.md → "Fleet deploys" section — replacement draft

> ## Fleet deploys (CI-on-merge is the only routine path)
>
> Merging a PR to `main` (owner click) triggers `.github/workflows/deploy.yml`,
> which deploys the fleet over Tailscale as the `deployer` user. **No agent,
> thread, or human runs routine deploys by hand anymore.**
>
> - Agents (all kinds): never run `deploy`, `morph`, `nixos-rebuild switch`,
>   `darwin-rebuild switch`, or `remote-build-*` against any host. Landing work
>   = getting a PR merged; the deploy happens by itself. Report "merged → CI
>   deploy queued/observed" and stop.
> - The workstation (`nixos`) and home-configs are NOT deployed by CI — the
>   owner activates those manually.
> - **Break-glass** (CI down, or a host needs a fix before CI can reach it):
>   owner + top-level T3 supervisor only, via `scripts/deploy.sh` and the
>   `deploying-hosts` skill's unchanged sudo/cert mechanics. A break-glass
>   deploy is reported to the owner with its reason, and the CI failure that
>   necessitated it gets an issue.
> - Never edit `.github/workflows/deploy.yml` or the deployer sudoers except
>   in a PR that calls the change out in its title; the reviewer checklist
>   treats deploy-plane diffs as high-scrutiny.

### 11.2 AGENTS.md → "Shared-repo git safety" — amendment draft

> - **`origin/main` is the source of truth** (was: local `main`). Work lands by
>   pushing its branch to origin and opening a PR; the OWNER merges. Local
>   checkouts track `origin/main` (T3 "Automatically pull" on the primary
>   checkout; worktrees rebase onto `origin/main` after `git fetch`).
>   _Superseded 2026-12-23: worktrees do NOT rebase onto `origin/main`. A
>   rebase rewrites commits and drops their signatures unless re-signed —
>   incompatible with the `required_signatures` ruleset that landed
>   2026-12-11 — and `strict_required_status_checks_policy` is `false`, so
>   GitHub never asks for a current base. Branch from current `origin/main`
>   at the start; merge `origin/main` into the branch (signed merge commit)
>   if it must absorb new work; otherwise accept a stale base once
>   `MERGEABLE` is confirmed. AGENTS.md → Shared-repo git safety, currency
>   bullet (measured incident: PRs #54–#58, 2026-12-23)._
> - The supervisor's landing role changes from "rebase + ff-merge into local
>   main + push" to "ensure each finished worktree branch is pushed, has a
>   PR, is reviewer-green, and is mergeable; combine or sequence related PRs;
>   report what awaits the owner's click". The supervisor NEVER pushes `main`
>   (the ruleset rejects it anyway once the bypass list is empty).
>   _Corrected 2026-12-23: the parenthetical is not right for the ruleset as it
>   stands. `protec main` (id 28405778) carries `required_signatures` +
>   `pull_request` + `required_status_checks` and NO `non_fast_forward` or
>   `deletion` rule, so a force-push or branch deletion is not
>   server-rejected — it is blocked only by the `RepositoryRole` bypass
>   actor and by doctrine (AGENTS.md: never force-push, never move a ref
>   another worktree has checked out). Doctrine, not the ruleset, is what
>   protects `main` from history rewrites today; adding the two rules is an
>   owner decision._
> - All existing prohibitions stand verbatim (no force-push, no ref moves of
>   checked-out branches, no rewinding to debug, recovery via reflog).
>
> _Amended 2026-12-11: the Controller merges (`gh pr merge --rebase`,
> owner-ask-gated) — "the OWNER merges" / "awaits the owner's click" above are
> superseded by the top-of-doc amendment note + triage item 9._

### 11.3 Skill changes

- `.opencode/skills/pushing-to-main/SKILL.md` → **retired** at phase 3
  (archive with a pointer to the new skill; keep the file until the ruleset is
  actually active — during the transition the supervisor push flow is still
  the live publish path).
- New `.opencode/skills/opening-prs/SKILL.md` (phase 1): branch naming
  (worktree branches as-is), push over SSH, PR body conventions (what/why/
  validation status/deploy impact — DNS-first? identity-order? mini?),
  requesting review (the webhook/poller picks it up automatically), watching
  checks, NO merging (the `merge_pull_request` tool isn't even exposed, §5.2),
  what to do when the reviewer requests changes.
  _Amended 2026-12-11: the shipped skill (`controller-workflow`, the name this
  draft called `opening-prs`) DOES merge — ask-gated `gh pr merge --rebase`
  (top-of-doc amendment note, triage item 9); the MCP merge-tool exclusion
  stands._
- New `.opencode/skills/reviewing-prs/SKILL.md` (phase 2, reviewer stack
  only): the §6.4 checklist, status/review posting conventions, untrusted-
  input rules, cost note (qwen4-max metered).
- `.opencode/skills/deploying-hosts/SKILL.md` → retitle to
  "break-glass manual deploys"; body unchanged except the header paragraph
  (routine path = CI; this skill is for CI outages and pre-CI phases) and the
  addition of "after a break-glass deploy, verify the next CI deploy of the
  same tree is a no-op success".

### 11.4 Transition plan (the two worlds, reconciled)

| Stage          | Publish path                                                                                                                                                                                                                                                                           | Deploy path                                  | Guard state      |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ---------------- |
| T0 (today)     | supervisor push (skill + owner ask)                                                                                                                                                                                                                                                    | manual `deploy` (skill + owner sudo handoff) | none server-side |
| T1 (phase 1–2) | **dual**: agents open PRs by convention; supervisor keeps landing+pushing what isn't PR-shaped yet; reviewer status appears but isn't required                                                                                                                                         | manual                                       | none server-side |
| T2 (phase 3)   | **PR-only**: ruleset active, supervisor push authorization revoked (skill retired, AGENTS.md amended in the same PR that flips the ruleset — sequence: owner enables ruleset, then lands the doc PR… which itself needs a PR: land the doc changes FIRST with T1 semantics, then flip) | manual                                       | ruleset          |
| T3 (phase 4+)  | PR-only                                                                                                                                                                                                                                                                                | **CI-on-merge**; manual = break-glass        | ruleset + CI     |

The T2 sequencing wrinkle is deliberate and called out: the AGENTS.md/skill
amendment PR is the last PR merged under the old rules and its merge
coincides with the owner flipping the ruleset on. After that, nothing lands
outside the PR flow.

## 12. Phased implementation plan (each phase independently shippable)

**Phase 0 — decisions.** Owner answers §13. No code.

**Phase 1 — author-side GitHub MCP + PR-by-convention.**

- Nix/repo: new `nix-config/modules/ai/mcp-github/{package.nix,secretspec.toml}`
  (author wrapper only); pathExists-gated `github` entry in
  `modules/ai/ai-opencode/mcp.nix`; secretspec scope wiring; `git add` before
  eval (AGENTS.md critical rule).
- Owner: create author PAT (§3.2); `sops` the value into
  `secrets/nixos.yaml`; `home-manager switch`; smoke-test the stdio handshake
  (`docs/mcp-servers.md` §5).
- Skills: new `opening-prs`; AGENTS.md gets a "PR flow (transition)" note —
  supervisor push path unchanged.
- Shippable value: agents open real PRs; owner merges them manually; reviewer
  = owner's eyes. Nothing else changes.
  _Amended 2026-12-11 (shipped reality): the skills landed as
  `controller-workflow` and `reviewing-pull-requests`; the supervisor
  direct-push path is abolished (not "unchanged"); the ask-gated Controller
  merges (top-of-doc amendment note, triage item 9)._

**Phase 2 — reviewer agent.**

- Owner: create reviewer GitHub account (+2FA into 1Password), grant repo
  read, create reviewer PAT (§3.2).
- Nix/repo: reviewer wrapper variant in `mcp-github`; `home-configs/
  reviewer-nixos.nix` + a reviewer-only opencode aggregate (mcp.nix split so
  the author entry is jacob-only and the reviewer entry is reviewer-only);
  `reviewer` unix user (`users-system.nix` pattern or a workstation host
  module); second t3/opencode instance (ai-t3code parameterization); sops
  file with a reviewer-only age recipient.
- T3: reviewer project (model `openrouter/qwen/qwen4-max`); webhook task per
  §6.3 option 1 (needs T3 Connect enabled on the workstation env) + polling
  task as safety net; GitHub repo webhook with HMAC secret + filters.
- Skills: new `reviewing-prs`.
- Shippable value: PRs get an automated independent review + status; owner
  still merges; still no server-side requirement (that's phase 3, gated on
  Pro).

**Phase 3 — branch protection (requires GitHub Pro, §4).**

- Owner: subscribe Pro; verify the reviewer's `agent-review/qwen4-max` status
  has reported at least once (context must exist to be selectable); create
  the `protect-main` ruleset (§7 table verbatim); choose the bypass list.
- Repo: land the AGENTS.md §11.1–§11.3 amendment PR (under T1/T2 semantics),
  retire `pushing-to-main`, flip the source-of-truth wording; enable T3
  "Automatically pull" on the primary checkout's project settings.
- Supervisor behavior change: stops landing/pushing `main`; shepherds PRs.
- Shippable value: server-enforced review+merge gating. Deploys still manual.

**Phase 4 — CI deploy (the big one).**

- Nix/repo (one PR, reviewer-flagged as deploy-plane):
  `modules/deploy/deployer-user.nix`, `modules/deploy/deployer-sudoers.nix`,
  `--ssh` extraSetFlags on augustus/cicero/aedilis, `deploy/fleet-ci.nix`,
  `services.github-runners` config for `ghrunner@nixos` (label `homelab`),
  `.github/workflows/deploy.yml` (owner-authored or owner-blessed, §10.3),
  shellcheck-gate harvest for any new scripts.
- Owner/admin-console: Tailscale federated identity (`auth_keys` scope,
  credential tag `tag:client-deploy`, and — because the secrets are
  environment-scoped — the `github-actions-deploy` environment), tailnet ACL:
  `tagOwners` for `tag:client-deploy` + `tag:server-deploy`, ssh rule
  `tag:client-deploy → dst [tag:server-deploy]` users `[deployer]`, AND the
  network grant on port 22 for the same src/dst (both legs required)
  - deny-everything-else grants for tag:client-deploy; GitHub Actions secrets
    `TS_OAUTH_CLIENT_ID`/`TS_AUDIENCE` on the `github-actions-deploy`
    ENVIRONMENT (not repo level) with a `main`-only deployment branch rule;
    register the self-hosted runner.
- Sequenced bring-up: deploy the target-side nix changes MANUALLY first
  (deployer user + sudoers + `--ssh` — break-glass path, exactly today's
  mechanics); verify `tailscale ssh deployer@aedilis true` from a manually
  joined tag:client-deploy node; first CI run as `workflow_dispatch` on an unmerged-
  nothing tree with `morph … dry-activate` (add a dispatch input for
  dry-run); then flip to real switch; watch three consecutive merge-triggered
  deploys before calling it routine.
- Docs: AGENTS.md §11.1 replacement lands; `deploying-hosts` becomes
  break-glass; `docs/deploy-runbook.md` gets a CI section + rollback note
  (revert-commit → merge → CI redeploys; per-host generation rollback
  unchanged).
- Shippable value: merge ⇒ fleet deployed, no human shell involved.

**Phase 5 — mini.** §8.4 verification items first (macOS Tailscale SSH or CI
key; sudo arrangement); ACL extension `tag:client-deploy → jacob@mini` (documented as
broader, §8.4); `mini` job appended to `deploy.yml` (`needs: fleet`, runs
after the NixOS fleet; main is pushed by definition). Until this phase,
`deploy mini` remains a manual/break-glass step after merges — explicitly
reported by the supervisor per the old runbook habit.

**Phase 6 — cleanup.** Retire legacy `remote-build-*` devshell commands (the
runbook's rollback window has long passed by then — or keep per owner
preference); remove retired yk1/yk3 static keys (already tracked in
`deploy-runbook.md`); delete the phase-2 polling task if the webhook proves
reliable; archive transition notes.

## 13. Open questions for the owner (decision-required)

1. **GitHub Pro** (~$4/mo): subscribe? Without it there is NO server-side
   branch protection on this private personal repo (§4) and the entire
   "enforced" story degrades to convention. Alternatives (org transfer, going
   public) are both worse.
2. **Runner strategy:** self-hosted `ghrunner` on the workstation
   (recommended, §9d) vs GitHub-hosted + a paid cache (9c) vs cold
   GitHub-hosted (9a)? Sub-question: is workstation uptime acceptable as a
   deploy dependency (it already hosts T3)?
3. **CI→fleet auth:** Tailscale workload identity federation (recommended,
   §8.5 A) vs the kanidm/step-ca M2M extension (B)? A implies accepting
   "tailnet ACL + ephemeral node" as the CI identity model and NOT extending
   the step-ca machinery.
4. **Deployer sudoers shape:** the §8.3 activation-only NOPASSWD rule — accept
   the documented root-equivalence caveat (§10.3)? (b) mini: verify/accept
   whatever NOPASSWD mini needs for `darwin-rebuild` activation, or keep mini
   manual indefinitely?
5. **Reviewer trigger:** T3 Connect webhook task (recommended; requires
   enabling T3 Connect on the workstation environment) + polling safety net,
   or polling only (no tunnel, no GitHub webhook)?
6. **Supervisor direct-push / ruleset bypass list:** empty bypass (nobody
   pushes `main`; recommended end-state) vs `Repository admin` bypass (owner
   keeps break-glass push)? And confirm: the supervisor's standing push
   authorization is revoked at phase 3 (§11.4 T2).
7. **Merge method:** rebase (preserves the per-commit `Agent-*` trailers +
   linear history; recommended), squash (one commit per PR — trailers survive
   only if copied into the squash message), or merge commits?
   _ANSWERED 2026-12-11 and RE-ANSWERED 2026-12-23: merge commits. The
   recommendation above was wrong for this repo — rebase-and-merge regenerates
   commits server-side without the committer's key, so it cannot satisfy
   `required_signatures`, and squash destroys the trailers. See the
   top-of-doc amendment and `docs/triage/README.md` item 10. The same
   signature logic is why a LOCAL rebase is not the branch-currency tool
   either (AGENTS.md → Shared-repo git safety, currency bullet)._
8. **Reviewer isolation:** separate unix user (option A, recommended) vs same
   user/two MCP entries (option B, MVP-acceptable)? A is meaningfully more
   setup (second HM config, second T3 instance, reviewer-only sops recipient).
9. **Reviewer model spend:** `openrouter/qwen/qwen4-max` metered on every PR
   — cap policy (e.g. cheap-model pre-pass, qwen4-max only for nix/deploy-
   plane or >N-line diffs)?
10. **Deploy environment protection — ANSWERED, and not as originally framed.**
    An environment is now REQUIRED (not an optional protection rule): the
    secrets are environment-scoped and the Tailscale credential expects the
    environment-form OIDC `sub` (see D8, superseded). The open question narrows
    to _required reviewers_: deliberately NOT configured, because every
    merge-triggered deploy would then wait on a human click, which defeats
    unattended deploys — the whole point of phase 4. The environment instead
    carries a `main`-only deployment branch rule, which is load-bearing as the
    compensating control for the branch scoping the environment-form subject
    loses (runbook B.2). Revisit only if you decide you want a human in the
    loop per deploy.

## 14. Not covered here

**Alert-triggered debug agents** — a future hook where Grafana alerts spawn a
read-only investigation thread (bug-investigation skill + the already-wired
read-only Grafana MCP, `nix-config/modules/ai/mcp-grafana/` +
`docs/grafana-mcp.md`/`docs/mcp-servers.md` §7) using logs/dashboards instead
of SSH. Explicitly **out of scope** for this plan; nothing here precludes it —
the reviewer-stack pattern (§6.2: dedicated user + scoped MCP + webhook/cron
trigger) is the template it would follow, with alertmanager → T3 webhook task
as the trigger and zero fleet-write credentials in that stack by design.

## 15. Corrections to assumptions in the task brief (research findings)

1. **"tailscale-ssh already live on praeconinus + aedilis"** — only
   **praeconinus** declares `services.tailscale.extraSetFlags = [ "--ssh" ]`
   (`system-configs/praeconinus/system.nix`). aedilis (and augustus/cicero)
   get only `["--webclient"]` from `modules/system/system-networking.nix`;
   if `--ssh` was ever set on aedilis at runtime it is undeclared state — and
   the praeconinus comment documents that runtime `tailscale set` state "every
   deploy used to reset". Phase 4 adds the flag to all three (§8.3).
2. **Branch protection is NOT available on GitHub Free for this repo**
   (private, personal account): rulesets and protection APIs 403 (§4). This
   gates the entire enforcement story on a Pro subscription — likely the
   single most important finding in this doc.
3. **"morph --sudo runs nixos-rebuild switch on the target"** — no: morph has
   no `--sudo` flag (already corrected in plan §7.4: `--passwd`/`--passcmd`),
   and activation is NOT `nixos-rebuild`: morph runs `sudo nix-env --profile
   /nix/var/nix/profiles/system --set <store-path>` + `sudo
   <store-path>/bin/switch-to-configuration <action>` (source-verified in
   `ssh/ssh.go` for this plan). The sudoers design (§8.3) is built on the
   real command shapes.
4. **"deploy system user with nix build/activation rights WITHOUT root"** —
   impossible as stated: NixOS activation IS root. The minimal honest
   mechanism is activation-only NOPASSWD sudoers, which is root-equivalent
   for anyone who can both ssh as the user and push a store path (§10.3).
   Build rights need no privilege at all (nix-daemon default allows local
   users).
5. **github-mcp-server in nixpkgs** — confirmed (owner asked): unstable
   v1.14.0, 26.05 v1.1.2. Also: the action input `authkey` of
   `tailscale/github-action` is deprecated upstream in favor of OAuth client /
   workload identity federation (`action.yml` deprecationMessage) — the plan
   uses federation.
6. **Reviewer enforcement ceiling:** "as enforced as possible" on a personal
   repo = separate GitHub account + statuses-scoped PATs + ruleset
   (approval + status + dismiss-stale + approve-last-push). GitHub offers no
   way to bind "the approver must be an agent of class X" — identity
   separation is the ceiling; §6.2 layers local isolation underneath it.
7. **mini's current non-interactive `darwin-rebuild` path is unverified**:
   `scripts/deploy.sh` runs it over plain ssh with no sudo-password plumbing,
   yet activation needs root (`repos/nix-darwin` darwin-rebuild.sh). Either
   mini's jacob already has NOPASSWD sudo (unknown, not in nix config) or
   sudo-requiring activations have never been exercised through this path.
   Must be checked on the box before phase 5 (§8.4, §10.4).
8. **CI's flake checkout needs no submodules**: `repos/*` are read-only
   references; all flake inputs are `github:` refs (flake.lock) — proven by
   the existing `ci.yml` nix-check job on GitHub-hosted runners.

## 16. Sources

In-repo (all read 2026-12-09): `docs/morph-deploy-plan.md`,
`docs/deploy-runbook.md`, `docs/mcp-servers.md`, `docs/grafana-mcp.md`
(via mcp.nix comments), `deploy/fleet.nix`, `scripts/deploy.sh`,
`.github/workflows/{ci,resume-deploy}.yml`,
`nix-config/modules/deploy/{deploy-token-broker,deploy-ssh-cert}.nix`,
`nix-config/modules/identity/identity-kanidm/deploy-client.nix`,
`nix-config/modules/users/{users-human,users-system}.nix`,
`nix-config/modules/system/system-networking.nix`,
`nix-config/modules/ai/ai-opencode/mcp.nix`,
`nix-config/modules/ai/mcp-grafana/package.nix`,
`nix-config/modules/ai/ai-t3code/{catalog,service}.nix`,
`nix-config/system-configs/praeconinus/{system,security}.nix`,
`nix-config/system-configs/aedilis/security.nix`,
`nix-config/system-configs/mini/`, `nix-config/constants.nix`,
`.opencode/skills/{pushing-to-main,deploying-hosts}/SKILL.md`, `AGENTS.md`,
`flake.nix`/`flake.lock`,
`repos/nixpkgs-{unstable,26.05}/pkgs/by-name/gi/github-mcp-server/package.nix`,
`repos/t3code/docs/user/{project-settings,remote-access,managed-policy}.md`,
`repos/nix-darwin/pkgs/nix-tools/darwin-rebuild.sh`.

Web (fetched/searched 2026-12-09): `DBCDK/morph` `ssh/ssh.go` (raw, master —
activation/sudo command shapes); `github/github-mcp-server` README +
`docs/{server-configuration,remote-server,github-app-auth,oauth-login}.md` +
GitHub Changelog 2025-10-29/2025-12-10 (tool consolidation, `--tools`,
lockdown/sanitization, App auth); GitHub Docs "About protected branches" /
"GitHub's plans" (Pro gating), `orgs/community` discussion #209198 +
tobiaskrug.com "Free plan, private repo: the protections you think you have"
(empirical 403s, Oct 2026); Tailscale docs "Tailscale GitHub Action"
(validated Jan 2026) + "Connect GitHub CI/CD workflows to private
infrastructure" + `tailscale/github-action` `action.yml` (authkey
deprecation, federation inputs).

## 17. Phase 4 status — implementation (2026-12-19)

> **Owner decisions adopted 2026-12-19 (recommendations accepted):** auth =
> **option A** (Tailscale workload identity federation, §8.5); build =
> **option (d)** (self-hosted runner on the workstation, §9) with the
> GitHub-hosted cold path kept as an escape hatch.

### 17.1 What landed (repo changes; branch `feat/cicd-phase4`)

| Path                                                                          | What it does                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.github/workflows/deploy.yml`                                                | Push-to-`main` + `workflow_dispatch` (with a `dry_run` input); concurrency group `deploy-fleet`, never cancelled; job on `[self-hosted, homelab]`; **root-free** inline WIF tailnet join on the self-hosted path (userspace `tailscaled`, `tailscale nc` ProxyCommand), action-based join on the GitHub-hosted escape path only; `tailscale ping` verification; `morph deploy deploy/fleet-ci.nix switch`. `ci.yml` untouched. |
| `deploy/lib.nix`                                                              | NEW: the flake bridge / health check / tag ordering extracted from `fleet.nix`, so the manual and CI fleets share one definition.                                                                                                                                                                                                                                                                                              |
| `deploy/fleet.nix`                                                            | Rewritten as a thin consumer of `lib.nix`; **values unchanged** (verified per host: hosts, users, tags, flags identical).                                                                                                                                                                                                                                                                                                      |
| `deploy/fleet-ci.nix`                                                         | NEW: CI fleet — all four hosts as `deployer`, MagicDNS names, `nixos` entry dropped, praeconinus `substituteOnDestination` kept.                                                                                                                                                                                                                                                                                               |
| `nix-config/modules/deploy/deployer-user.nix`                                 | NEW: `deployer` normal user, no groups, no keys; `allowed-users` + `trusted-users` for `nix-store --serve` receive (see D3).                                                                                                                                                                                                                                                                                                   |
| `nix-config/modules/deploy/deployer-sudoers.nix`                              | NEW: activation-only `Cmnd_Alias` (nix-env `--set` + switch-to-configuration), user-scoped `secure_path` pin, sibling-import assertion.                                                                                                                                                                                                                                                                                        |
| `nix-config/modules/deploy/deployer-target.nix`                               | NEW: per-host aggregate (user + sudoers + `--ssh`); imported by aedilis/augustus/cicero/praeconinus.                                                                                                                                                                                                                                                                                                                           |
| `nix-config/modules/ai/ai-github-runner/github-runner.nix`                    | NEW: `services.github-runners.homelab` as `ghrunner`, ephemeral, label `homelab`, **module-default hardening with no relaxations at all** (no sudo grant of any kind) + `openssh`/`tailscale`/`curl`/`jq` on the unit PATH.                                                                                                                                                                                                    |
| `nix-config/system-configs/{aedilis,augustus,cicero,praeconinus}/default.nix` | Import `nixos.deployer-target`.                                                                                                                                                                                                                                                                                                                                                                                                |
| `nix-config/system-configs/praeconinus/system.nix`                            | Drops its hand-set `--ssh` (now owned by the shared module; list concatenation would otherwise emit `--ssh --ssh`).                                                                                                                                                                                                                                                                                                            |
| `nix-config/system-configs/nixos/default.nix`                                 | Import `nixos.github-runner`.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `docs/deploy-runbook.md`                                                      | New CI section first (routine path), manual phases retained as break-glass, owner click-by-click checklist, rollback, limitations.                                                                                                                                                                                                                                                                                             |

### 17.2 Deviations from the plan text (each justified)

- **D1 — `deploy/lib.nix` is new.** §8.2 says fleet-ci is "a thin overlay on
  deploy/fleet.nix". Nix has no import-with-overrides of a sibling file's
  `mkHost` without parameterizing it; a shared lib is the smallest shape that
  keeps ONE definition. `fleet.nix`'s evaluated values are unchanged (verified).
- **D2 — `deployer-target.nix` aggregate.** §8.3 lists separate modules; the
  aggregate exists so a host cannot import the sudoers without the user (the
  assertion also enforces it) and so `--ssh` is declared once.
- **D3 — `deployer` joins `nix.settings.trusted-users`, not just
  `allowed-users`.** §8.3 item 1 and §10.4 say "verify allowed-users"; that is
  NOT sufficient. Nix 2.34's daemon downgrades an untrusted client's
  `dontCheckSigs` (`src/libstore/daemon.cc`: `if (!trusted && dontCheckSigs)
  dontCheckSigs = false`), and the targets have no signing key, so every push
  fails with "cannot add path … lacks a signature by a trusted key". The
  alternatives — `require-sigs = false` global to each host, or per-target
  signing keys distributed to CI — are worse (broader weakening / a new root
  key to manage). **Residual, stated canonically in §10.3: `trusted-users` is
  daemon-root-equivalent, i.e. the same class §10.3 already concedes to the
  CI credential. This is a correctness measure, not a hardening one.**
- **D4 — runner sudo: ELIMINATED, not scoped** (amended 2026-12-19, round-2
  review F4). §9's hardening list says "no sudo"; the first cut of this
  branch granted a narrow `Cmnd_Alias` for `tailscale/github-action@v4`'s
  install + `up`. That was **unsound and is removed**: the action's Linux
  install is an unconditional `sudo cp` of its own downloaded tarball payload
  to `/usr/local/bin/tailscale{,d}`, immediately followed by `sudo -E`
  execution of those paths (`src/main.ts` `installTailscaleLinux`,
  `installCachedBinaries`, `startTailscaleDaemon`, `connectToTailscale`).
  The _content_ is whatever the action resolves at run time, so pinning the
  source or the destination — the two directions the review suggested —
  still leaves merged-main code choosing bytes that root executes
  (`cp * /usr/local/bin/tailscale` matches `/` and spaces; even a fully
  literal rule just installs attacker-chosen content). **No sudoers rule can
  make this safe.** The self-hosted path therefore does the federation
  inline with a userspace `tailscaled`
  (`--tun=userspace-networking --state=mem:`): no TUN device, no
  `CAP_NET_ADMIN`, no root, no `/usr/local` writes — verified up with a
  **zero-capability** bounding set (see §17.3). `ssh`/`scp`/
  `nix-copy-closure` reach the tailnet through `tailscale nc` as an ssh
  `ProxyCommand` (`SSH_CONFIG_FILE`, which morph also forwards to
  `NIX_SSHOPTS`). The `tailscale/github-action` remains ONLY on the
  GitHub-hosted escape path, where its `sudo` moves no privilege boundary
  (disposable VM, runner already has passwordless sudo). Consequence: the
  runner's `CapabilityBoundingSet`, `PrivateDevices`, `PrivateMounts`,
  `PrivateUsers`, `ProtectSystem` and `NoNewPrivileges` are all back at the
  nixpkgs module's hardened defaults (§17.3).
- **D5 — runner sandbox relaxations: NONE** (superseded; was the F1/F3
  finding). The first cut relaxed `PrivateMounts`/`PrivateUsers`/
  `ProtectSystem`/`NoNewPrivileges` and added `/usr/local/bin` to
  `ReadWritePaths` "for the Tailscale action", with a comment claiming each
  was "verified against the action sources". That claim was **overstated and
  the relaxations were wrong**: `ReadWritePaths=/usr/local/bin` fails unit
  start on NixOS (`226/NAMESPACE`, `/usr/local` does not exist), and
  `PrivateDevices=true` plus an empty `CapabilityBoundingSet` leaves
  `tailscaled` with no `/dev/net/tun` and no `CAP_NET_ADMIN`. With the action
  gone (D4) every one of those knobs returns to the module default; the only
  override left is a tighter `UMask = "0077"`. Corrected statement: the
  relaxations were forced by an action whose install path was itself
  unsafe, so the right fix was to remove the action, not to widen the
  sandbox.
- **D6 — token type is a fine-grained PAT, not a registration token.** §8.2
  says "registration token via sops". With `ephemeral = true` the runner
  re-registers after every job; a registration token expires in 1 h
  (module docs), so the second deploy would fail. The runbook documents the
  exact owner command and the PAT-scope requirement. (Verified the stored
  agent `gh` token CAN mint a 1-h registration token — not used.)
- **D7 — mini deferred (phase 5).** §8.4 says feasible-but-later; the repo has
  no Tailscale module for mini (GUI app), so the ACL/darwin path is unverified
  here. `deploy mini` remains manual; the workflow has no mini job.
- **D8 — SUPERSEDED 2026-12-19: the environment is REQUIRED, not optional.**
  Originally: "no `environment: fleet` — the §8.1 draft marks it optional; the
  workflow omits it so no repo-settings click is load-bearing for the first
  run." All three clauses are now false. `deploy.yml` declares
  `environment: github-actions-deploy` because (a) the owner provisioned
  `TS_OAUTH_CLIENT_ID`/`TS_AUDIENCE` as ENVIRONMENT secrets, which GitHub
  injects only into a job naming that environment, and (b) her Tailscale
  federated identity credential was created for that environment, so the OIDC
  `sub` it expects is the environment form — which _replaces_ the ref form, so
  the two must agree or the exchange 400s. And a repo-settings click IS
  load-bearing: the environment's `main`-only deployment branch rule is the
  compensating control for the branch scoping the environment-form subject
  loses (without it, a `workflow_dispatch` from any branch presents an
  identical subject). See runbook A.3/B.2/B.4 and §17.4 item 2.
- **D9 — `dry_run` dispatch input + `tailscale ping` step added.** §12 phase 4
  says "add a dispatch input for dry-run"; §8.1's draft is silent on the ping
  (the action README recommends it). Both are additive.

### 17.3 Verification items (§10.4) — results

| Item                                                    | Result                                                                                                                                                                                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/home/jacob` mode ≤ 0750 on the workstation            | **PASS** — `700 jacob` (measured 2026-12-19).                                                                                                                                                                                   |
| `nix.settings.allowed-users` permits `deployer` receive | **PASS with D3** — `allowed-users = ["@wheel" "deployer"]` and `trusted-users` gains `deployer` on all four targets (eval-verified). allowed-users alone would fail (see D3).                                                   |
| MagicDNS names resolve inside the tailnet               | **PASS** — `getent hosts` resolves all four `<host>.neko-bicolor.ts.net` to 100.x addresses; `tailscale status` lists exactly those names, and `augustus`/`cicero` show as `tagged-devices` (SSH is ACL-gated, not name-gated). |
| mini's sudo arrangement for `darwin-rebuild` (§8.4)     | **DEFERRED — open**. Not verifiable from the workstation runner (needs mini shell). Deferred with mini (D7); the runbook records it as the phase-5 blocker.                                                                     |
| `set_commit_status` in github-mcp-server v1.14.0        | **PASS (resolved earlier)** — `docs/github-mcp.md` §7: v1.14.0 has NO `set_commit_status`; the reviewer uses `pull_request_review_write` + a status via `gh`, documented in phase 2. This phase does not consume it.            |
| Second-T3-environment-as-second-user topology (§6.2)    | **N/A for phase 4** — no reviewer/T3 change here.                                                                                                                                                                               |

Also verified during implementation:

- `morph eval deploy/fleet-ci.nix <host>.config.deployment.targetHost|targetUser`
  returns the MagicDNS name + `deployer` for all four hosts;
  `deploy/fleet.nix` returns identical values to the pre-change file for all
  five entries (hosts, users, tags, `buildOnly`, `substituteOnDestination`).
- `security.sudo.configFile` on augustus renders the `DEPLOY_ACTIVATE` alias +
  the `Defaults:deployer secure_path` line.
- The runner's effective systemd config: `User=ghrunner`, `ProtectHome=true`,
  `ProtectSystem=full`, `PrivateMounts=false` (documented relaxation),
  `ReadWritePaths=["/usr/local/bin"]`.
- `gh api …/actions/runners` works with the stored token (runner list visible,
  currently empty).

### 17.3b Round-2 re-verification (2026-12-19, after the review's F1–F5)

Config-reads and measurements are listed separately on purpose — an eval'd
value is not a runtime result, and the round-1 table conflated them.

**Measured (commands run, results observed):**

| Claim                                                    | Method                                                                                                                                                  | Result                                                                                                                                                                                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Userspace `tailscaled` needs no privileges               | `unshare --user --map-root-user` + `capsh --drop=all` (zero effective + bounding caps), then start `tailscaled --tun=userspace-networking --state=mem:` | **PASS** — socket up, `ipn state: Logged out`; only benign warnings (UDP buffer hints, absent `/dev/tpmrm0`)                                                                             |
| …whereas default TUN mode cannot                         | same jail, `tailscaled --state=mem:` with `--tun` default                                                                                               | **FAILS as expected** — 18 `permission denied` (no `/dev/net/tun`, no `CAP_NET_ADMIN`)                                                                                                   |
| The runner unit PATH resolves every binary the job needs | render `…github-runner-homelab.environment.PATH`, then `env -i PATH=$RENDERED nix develop --command …` probing each name                                | **PASS** — `ssh`, `scp`, `nix-copy-closure`, `morph`, `nix`, `tailscale`, `curl`, `jq` all resolve; **`sudo` MISSING** (asserted absent, see below)                                      |
| No sudo is granted anywhere                              | `grep` the rendered unit + module for `sudo`/`/usr/local/bin`/`GHRUNNER`                                                                                | **PASS** — no `security.sudo` rules, no `ReadWritePaths`, no `/usr/local` reference in the module                                                                                        |
| Workflow YAML is well-formed                             | `nix run nixpkgs#actionlint -- -shellcheck= .github/workflows/deploy.yml`                                                                               | **PASS** — rc 0 (caught and fixed a YAML `:`-in-scalar authoring bug)                                                                                                                    |
| Runner unit renders module-default hardening             | `nix eval … .systemd.units."github-runner-homelab.service".text`                                                                                        | **PASS** — `PrivateDevices/PrivateMounts/PrivateTmp/PrivateUsers=true`, `ProtectSystem=strict`, `ProtectHome=true`, `NoNewPrivileges=true`, `CapabilityBoundingSet=` empty, `UMask=0077` |

**Config-reads (static inspection — NOT runtime evidence):**

- The rendered unit text above is a render, not a `systemctl start`; the unit
  has never started on this host because the token file does not exist yet
  (`ConditionPathExists`), which is the owner's bring-up step (§17.4).
- `tailscale nc` was exercised only against a **logged-out** daemon (no
  federation credential here); that proves the subcommand/dial path exists,
  not that an authenticated peer accepts the connection. The authenticated
  leg needs the owner's `tag:client-deploy` bring-up.

### 17.4 What awaits the owner (blocking the flip)

1. Tailscale admin console: `tag:client-deploy` AND `tag:server-deploy` +
   tagOwners for both; apply `tag:server-deploy` to aedilis/augustus/cicero/
   praeconinus only; the federated identity (`auth_keys` scope, credential tag
   `tag:client-deploy`); the SSH ACL rule `tag:client-deploy → dst
   [tag:server-deploy]` users `[deployer]`; **the network grant on port 22 for
   the same src/dst** (an ssh rule authenticates but does not carry packets);
   and an audit that `tag:client-deploy` reaches nothing else (§8.3 item 4).
   Click-by-click in `docs/deploy-runbook.md`. **DONE 2026-12-19** (verified:
   Tailnet Lock off via `tailscale lock status`; the four targets tagged and
   `nixos`/`mini` not, via the live netmap).
2. GitHub Actions secrets `TS_OAUTH_CLIENT_ID` / `TS_AUDIENCE` — as
   ENVIRONMENT secrets of `github-actions-deploy`, which the workflow's `fleet`
   job declares; that environment carries a `main`-only deployment branch rule
   as the compensating control for the branch scoping the environment-form OIDC
   `sub` claim loses. **DONE 2026-12-19.**
3. Fine-grained PAT (`self-hosted runners: R/W`, 90 d) → sops →
   `system-configs/nixos/secrets/github-runner.yaml` + the declaration in
   `deploy.nix` (runbook C).
4. The manual deploy window: `deploy aedilis augustus cicero praeconinus nixos
   mini` in that order (installs the deployer/sudoers/`--ssh`/runner), then
   `workflow_dispatch` with `dry_run: true`, then `false`, then three
   consecutive merge-triggered deploys (§12 phase 4 exit criterion).
5. §11 policy amendments (AGENTS.md "Fleet deploys" / "Shared-repo git safety"
   / skill changes) — **NOT landed**; owner sign-off gate. The current
   AGENTS.md still says deploys are manual-only, which stays true until the
   flip.

### 17.5 Not testable before the flip

The workflow cannot be exercised end-to-end until (a) it is merged (Actions
only runs workflows from the default branch for `push`), (b) the runner is
registered (needs the sops PAT + a `deploy nixos`), and (c) the Tailscale
federated identity + ACL exist. Locally verified instead: the workflow YAML
parses, `fleet-ci.nix` evaluates per host, the sudoers/runner configs eval,
and the Nix-side validation gates pass. The first real run must be supervised
(runbook E: dispatch `dry_run: true` first).

**SSH host-key trust (round-1 finding F5) — decision + residual.** morph only
disables host-key checking when `SSH_SKIP_HOST_KEY_CHECK` is set
(`ssh.go` `createSSHContext`; it forwards the same option to
`nix-copy-closure` via `NIX_SSHOPTS`). The deployer user has no
`~/.ssh/known_hosts` and the Tailscale SSH servers **self-generate** their
host keys (`tailssh/hostkeys.go` `getHostKeys` — it uses the system OpenSSH
keys when root can read them, otherwise mints Tailscale-specific ones),
so there is nothing declaratively pinnable at build time. The workflow sets
**`SSH_SKIP_HOST_KEY_CHECK=1`**, and the honest justification is that the
transport is already authenticated end-to-end by WireGuard node keys under
the tailnet ACL — host-key verification would add no independent assurance
here, because the same control plane that would vouch for the key already
decides who may connect. Residuals carried forward, not hidden:

1. A **malicious/compromised tailnet node that hijacks a fleet host's name**
   can present any host key and be accepted. Mitigated only by the ACL
   (`tag:client-deploy` → four named hosts, nothing else) and Tailscale's own node-key
   authentication — the same trust root that already gates the deploy.
2. **TOFU pinning is possible but unowned.** A per-run `ssh-keyscan`
   into a job-temp `known_hosts` would catch a changed key mid-run but is
   itself unauthenticated first-use trust — it buys consistency, not
   identity. Deliberately not implemented; if wanted, it belongs with a
   declarative known_hosts pin generated from the tailnet admin API, which
   is a separate change.
3. The `nix-copy-closure` leg inherits the same flag by construction, so it is
   equally unverified. Not a separate hole, but worth stating once.

**Also unverifiable until the flip:** the GitHub OIDC `id-token` exchange
against the real Tailscale federated identity (the workflow's `curl` +
`jq` path was only syntax-checked), the ACL actually permitting
`tag:client-deploy → deployer@<host>`, and `tailscale ping` success for all four hosts.
