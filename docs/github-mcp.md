# GitHub MCP Server (author role) — Runbook

> Agentic CI/CD plan **phase 1** (`docs/agentic-cicd-plan.md` §5, §12). Status:
> **declarations landed, provisioning pending** (2026-12-10). PR-lifecycle access for
> the workstation agent stacks (opencode + t3code inheritance). Cross-stack pattern:
> `docs/mcp-servers.md` — this is the THIRD server built along it (after 1Password,
> `docs/1password-agent-integration.md`, and Grafana, `docs/grafana-mcp.md`). The
> reviewer-role wrapper is phase 2 — see §7 for the verified `set_commit_status`
> finding that changes plan §6.4's status-posting shape.

## 1. What exists now

| Piece                                 | Where                                                                                                           | Auth                                                    | State                                                                                                                                                         |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wrapper flake pkg `mcp-github-author` | `modules/ai/mcp-github/package.nix` (x86_64-linux only; wraps nixpkgs-unstable github-mcp-server 1.14.0, stdio) | GitHub fine-grained PAT, resolved at exec (env or file) | **built + smoke-tested** (handshake, exactly the 5 allowlisted tools, clean failure without token)                                                            |
| opencode entry (workstation)          | `modules/ai/ai-opencode/mcp.nix` (`mcp.servers.github` + HM sops secret `github_pat_author`)                    | PAT FILE path via `environment`                         | **declared, pathExists-GATED** — absent from `opencode.json` until `modules/ai/mcp-github/secrets/nixos.yaml` exists                                          |
| — inherited by t3code                 | (none — t3's opencode driver spawns `opencode serve` with `extendEnv:true`)                                     | same                                                    | automatic (`docs/mcp-servers.md` §3)                                                                                                                          |
| openclaw entry (mini)                 | —                                                                                                               | —                                                       | **deliberately NOT wired** (plan §5.3: mini's agent does not open/review PRs; the gated-block pattern is ready in `docs/mcp-servers.md` §4.3 if that changes) |
| SecretSpec declarations               | `modules/ai/mcp-github/secretspec.toml` (profile `nixos`)                                                       | n/a (declaration only)                                  | **declared; NOT provisioned** — `secrets-check nixos` reports this secret missing until §4 runs                                                               |

## 2. Design decisions

- **Local stdio server, NOT the remote hosted `api.githubcopilot.com/mcp/`** (plan §5.1):
  the version stays pinned via nixpkgs, the PAT stays on the workstation, and it matches
  the house MCP pattern. The remote form remains documented as the shape example in
  `docs/mcp-servers.md` §4.2.
- **PAT auth — not OAuth login, not GitHub App auth** (plan §5.1): the workstation must
  stay headless-compatible for this server (rules out the browser OAuth flow), and
  upstream itself flags App auth as unsuitable as a long-lived high-privilege credential
  next to an agent; one App = one identity, while the plan needs two differently scoped
  roles (author/reviewer), which two fine-grained PATs give directly.
- **Least privilege via `--tools` (individual tools), not `--toolsets`** — tool-level is
  strictly tighter (upstream `docs/server-configuration.md` "Specifying Individual
  Tools"). Author allowlist (PR lifecycle only):
  `pull_request_read, create_pull_request, update_pull_request, update_pull_request_branch,
  list_pull_requests`.
  - `push_files` EXCLUDED: agent branch pushes go through git/SSH, where commit signing +
    the nano key already apply.
  - `merge_pull_request` EXCLUDED: merges never ride the MCP server — the ask-gated
    Controller merges via the `gh` CLI (owner decision 2026-12-11, `docs/triage/README.md`
    item 9; was "the owner clicks merge, full stop" — see the plan's top-of-doc amendment).
- **The PAT scope is the real fence; the `--tools` allowlist is UX/context hygiene**
  (plan §3.2): fine-grained PAT, `rae-hill/homelab` only, 90-day expiry; Pull requests
  R/W; Contents R/W; **NO Commit statuses** (an author agent cannot green its own PR —
  the load-bearing half of the separate-reviewer enforcement), **NO Workflows**,
  everything else NONE. With fine-grained tokens the GitHub API enforces these
  permissions regardless of which tools the MCP server exposes.
- **Token value flows file → child env only.** Unlike mcp-grafana (which re-reads a
  `_FILE` path on every request), github-mcp-server v1.14.0 reads ONLY the
  `GITHUB_PERSONAL_ACCESS_TOKEN` env VALUE (`cmd/github-mcp-server/main.go`; no
  file-path form exists). The wrapper resolves, in order: (a) the env var already set —
  passthrough for manual runs; (b) `GITHUB_PAT_FILE` — opencode's MCP `environment`
  points it at the HM sops secret's live path; (c) the HM sops-nix default path
  (`~/.config/sops-nix/secrets/github_pat_author`). In cases (b)/(c) it reads the file
  and exports the value into the exec'd server child's environment alone — never into
  `opencode.json`, the Nix store, or the wrapper's argv (`docs/mcp-servers.md` §4.2).
- **v1.14.0 tool-name verification** (plan §5.2 + §10.4 item, done 2026-12-10): all five
  author names verified against the v1.14.0 README tools table AND the source registry
  (`pkg/github/*`; flake input `nixpkgs-unstable` rev matches `repos/nixpkgs-unstable`
  HEAD), and the stdio smoke test registers exactly those 5 tools. **`set_commit_status`
  does NOT exist in v1.14.0** — zero occurrences in the source tree, no entry in
  `pkg/github/deprecated_tool_aliases.go`, and passing it to `--tools` fails startup
  (`failed to build inventory: unknown tools specified in WithTools: set_commit_status`,
  empirically confirmed); upstream `main` (checked 2026-12-10) has no commit-status
  write tool either. Consequences for phase 2: §7.

## 3. Agent usage (once provisioned)

Five tools, PR lifecycle only:

- `list_pull_requests` — e.g. `state=open` on `rae-hill/homelab` (plan §6.3 option 2's
  polling trigger uses exactly this).
- `pull_request_read` — methods `get`, `get_diff`, `get_files`, `get_commits`,
  `get_status` (combined commit status, READ-only), `get_reviews`, `get_review_comments`,
  `get_comments`, `get_check_runs`.
- `create_pull_request` — open a PR from an already-pushed branch (the branch push itself
  stays git/SSH per house rules — AGENTS.md "Shared-repo git safety").
- `update_pull_request` — edit title/body/draft state, request reviewers.
- `update_pull_request_branch` — bring a PR branch up to date with its base.

Stacks:

- **opencode (workstation):** `/mcp` shows server `github`.
- **t3code:** same config via inheritance — after a config change use T3 **Settings →
  Providers → Refresh provider status**.
- **openclaw (mini):** not wired (deliberate, plan §5.3).

## 4. Owner manual steps (in order)

### 4.1 GitHub — author fine-grained PAT

1. As `rae-hill`: **Settings → Developer settings → Fine-grained tokens → Generate new
   token** (<https://github.com/settings/personal-access-tokens/new>).
2. Token name: **`homelab-author`**; Expiration: **90 days** (calendar-rotate; plan
   §3.2).
3. Repository access: **Only select repositories** → `rae-hill/homelab`.
4. Permissions (exactly — plan §3.2 table):
   - **Contents: Read and write**
   - **Pull requests: Read and write**
   - Metadata: Read-only (forced)
   - Commit statuses: **NONE** · Workflows: **NONE** · Administration / Repository hooks
     / Secrets / Variables / Deploy keys / Environments / Members / Projects /
     Discussions: **NONE**
5. **Generate token** and copy it NOW (starts with `github_pat_…`, shown once).

### 4.2 Workstation secret (owner only — agents never run sops or see the value)

```sh
sops nix-config/modules/ai/mcp-github/secrets/nixos.yaml
# the root .sops.yaml creation rule (secrets/<dir>/<file>.yaml) already covers this
# path — it encrypts to all host age keys on save.
# add key:  github_pat_author: <paste the homelab-author token>
git add nix-config/modules/ai/mcp-github/secrets/nixos.yaml && git commit  # ciphertext only
```

Committing the file OPENS the pathExists gate: the next `home-manager switch` declares
the HM sops secret and adds `github` to `~/.config/opencode/opencode.json`.

### 4.3 1Password recovery backup

Per `docs/1password-agent-integration.md` §4 conventions — a human backup copy; value
via stdin so it never hits shell history:

```sh
printf '%s' "$TOKEN" | op item create --category 'Secure Note' \
  --title 'secretspec/homelab/nixos/github_pat_author' notesPlain=-
```

### 4.4 Deploy

```sh
home-manager switch --flake ~/git/homelab#jacob@nixos
```

Workstation only — no fleet host is touched by this feature (mini is not wired).

## 5. Verification

1. **Handshake smoke without any client** — works even pre-provisioning with a
   placeholder PAT file: startup performs no API call, it only requires the env var to
   be non-empty:

   ```sh
   W=$(nix build .#packages.x86_64-linux.mcp-github-author --no-link --print-out-paths)/bin/mcp-github-author
   ( printf '%s\n' \
     '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
     '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
     '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 3 ) \
     | GITHUB_PAT_FILE=~/.config/sops-nix/secrets/github_pat_author "$W" 2>/dev/null \
     | jq -c 'select(.id==2) | [.result.tools[].name]'
   # expect exactly:
   # ["create_pull_request","list_pull_requests","pull_request_read","update_pull_request","update_pull_request_branch"]
   ```

   **Gotcha (observed on v1.14.0):** do NOT feed the requests from a heredoc that closes
   stdin immediately — the server exits at EOF and can drop the in-flight responses
   (empty stdout, exit 0). The trailing `sleep 3` keeps stdin open until the replies are
   out.
2. **Clean failure without a token:** run `$W </dev/null` with neither
   `GITHUB_PERSONAL_ACCESS_TOKEN` nor a readable PAT file → three-line guidance error on
   stderr, exit 1.
3. **Rendered config:**

   ```sh
   nix build '.#homeConfigurations.jacob@nixos.config.xdg.configFile."opencode/opencode.json".source' \
     --no-link --print-out-paths | xargs jq '.mcp.servers | keys'
   ```

   → includes `"github"` once §4.2's file is committed; before that it is absent (the
   gate working as designed — verified 2026-12-10: `["1password","grafana"]`).
4. **opencode (post-provisioning):** start a session → `/mcp` shows `github` connected →
   ask the agent to call `list_pull_requests` (`state=open`) on `rae-hill/homelab` —
   proves PAT auth end-to-end without writing anything.
5. **t3code:** Settings → Providers → Refresh provider status; the github tools appear.
6. **Fence proofs:** `tools/list` has no `merge_pull_request` (merges never ride the MCP
   server — the ask-gated Controller merges via the `gh` CLI, owner decision 2026-12-11 /
   triage item 9; WORKERS never merge — convention per AGENTS.md/skills. The server-side
   ruleset IS now live (2026-12-11: `protec main` = required_signatures + required PR with
   1 approval + merge-only method; repo squash disabled — triage item 10), so the
   opencode ask-prompt is the approval gate on top of a real server-side gate, no longer
   the only one); a raw
   `POST /repos/rae-hill/homelab/statuses/<sha>` with the author PAT → `403` (Commit
   statuses NONE — an author agent cannot green its own PR even via raw API).

## 6. Caveats / risks

- **PAT expiry (90 days):** an expired token surfaces as 401s in tool calls. Rotation =
  new PAT → `sops` edit (§4.2) → commit → `home-manager switch`. The wrapper re-reads
  the file at every server START; a RUNNING MCP server keeps the old value in memory —
  after rotating, reconnect via a new opencode session (or `/mcp`).
- **Version bumps:** track `pkgs-unstable.github-mcp-server`. Upstream actively
  consolidates/renames tools (renamed tools survive ONLY if listed in
  `pkg/github/deprecated_tool_aliases.go`). After a bump, re-verify the allowlist names
  against the README tools table and re-run §5.1 — an invalid name fails server startup
  loudly, which is the desired drift behavior.
- **`secrets-check nixos` is intentionally red** on `github_pat_author` until §4
  provisions it (same accepted state as the grafana rollout). Nix evaluation stays green
  throughout: the entry is `builtins.pathExists`-gated (pattern:
  `modules/shell/shell-ssh-sk.nix`).
- **Workflow files are NOT token-fenced on the SSH path:** the author PAT lacks
  `workflows` permission, but agent branch pushes ride SSH/nano (full account
  capability) — so the `.github/workflows/**` guard is procedural until phase 3 (owner
  authors or blesses workflow changes; the reviewer checklist flags deploy-plane diffs —
  plan §10.3), not token-enforced.
- **Token in the child env:** the PAT value necessarily lives in the MCP server
  process's environment (upstream supports nothing else). Same exposure class as
  grafana's gateway export: 0400 jacob-owned secret file, value never in store, configs,
  or argv; `/proc/<pid>/environ` is jacob+root only.
- **Attribution:** every author action appears on GitHub as `rae-hill` (the PAT lives on
  the owner account). Commits carry `Agent-*` trailers (AGENTS.md); PR bodies should too
  (the `controller-workflow` skill — drafted as `opening-prs` in the plan — covers
  PR-body conventions; separate lane).

## 7. Phase 2 preview — reviewer wrapper + the `set_commit_status` finding

The reviewer-role wrapper (`mcp-github-reviewer`, plan §5.2) is deliberately NOT built
yet: nothing would declare it — the reviewer stack (dedicated unix user, own HM config,
second t3/opencode instance, reviewer-only sops age recipient) is plan §6.2/phase-2 and
gated on owner decisions (plan §13 #8/#9) — and its planned tool list cannot ship
verbatim:

**Verified finding (resolves plan §10.4's `set_commit_status` item, 2026-12-10):**
github-mcp-server v1.14.0 has NO `set_commit_status` tool (source-wide zero occurrences;
no deprecation alias; `--tools set_commit_status` fails startup — see §2). The v1.14.0
surface only READS commit statuses (`pull_request_read` method `get_status`), and
upstream `main` has no commit-status write tool either. The other three planned reviewer
tools DO exist in v1.14.0: `pull_request_read`, `pull_request_review_write`,
`get_file_contents`.

Consequence: plan §6.4's `agent-review/qwen4-max` commit status — and with it the
phase-3 ruleset's required-status-check leg (plan §7) — cannot be posted through the
local github-mcp-server as pinned. Options for phase 2 (owner decision):

| Option                                     | Shape                                                                                                                  | Trade-off                                                                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| a. Review-only gate (drop the status)      | reviewer wrapper = `pull_request_read,pull_request_review_write,get_file_contents`; ruleset requires the approval only | simplest; loses the machine-readable gate independent of review-dismissal semantics                                                          |
| b. Status via REST from the reviewer stack | reviewer posts `POST /repos/{owner}/{repo}/statuses/{sha}` (curl + reviewer PAT; statuses R/W per plan §3.2)           | keeps BOTH gates; one shell step outside MCP in the `reviewing-pull-requests` skill (drafted as `reviewing-prs` in the plan); zero new infra |
| c. Status via a CI workflow                | a small workflow posts the status after the reviewer signals                                                           | status comes from the Actions identity; extra moving part + a signal channel to build                                                        |
| d. Remote MCP server for the reviewer leg  | `https://api.githubcopilot.com/mcp/` with the reviewer PAT                                                             | un-pins the version — the very property plan §5.1 chose local mode for; tool surface unverified                                              |

(b) is the closest to plan §6.4's intent with zero new infrastructure.

When phase 2 lands: the reviewer variant is one more `mkMcpGithub` call in
`modules/ai/mcp-github/package.nix` (the builder is parameterized: name/tools/secret
name), a reviewer-only sops file OUTSIDE the root `.sops.yaml` all-hosts key group (plan
§5.2), and the reviewer stack declaration per plan §6.2 option A.

## 8. Phase 4 preview (out of scope)

Delivery stays sops-only for now. When `docs/secretspec-migration-plan.md` Phase 4 flips
`host_op_*`, `github_pat_author`'s chain (`["host_op_nixos", "sops_mcp_github_nixos"]`)
picks up the 1Password leg automatically and `secretspec import onepassword` migrates
the value; the runtime delivery (wrapper PAT-file read → child env) does not change.
