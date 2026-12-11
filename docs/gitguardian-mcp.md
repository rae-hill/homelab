# GitGuardian MCP Server (incident triage) — Runbook

> Status: **declarations landed, provisioning pending** (2026-12-11). Incident
> read + ask-gated triage-write access for the workstation agent stacks
> (opencode + t3code inheritance). Cross-stack pattern: `docs/mcp-servers.md` —
> this is the FOURTH server built along it (after 1Password, Grafana and
> GitHub, `docs/github-mcp.md`). Upstream: <https://github.com/GitGuardian/ggmcp>
> pinned at **v1.0.1** (tag `v1.0.1`, commit `d9e35a5fc4`).

## 1. Motivation

The repo's hardened ruleset REQUIRES the **`GitGuardian Security Checks`**
status context on every PR (owner decision 2026-12-11, `docs/triage/README.md`
item 10). GitGuardian's GitHub App scans **every commit of a PR server-side**
and concludes the check run `Failed` when it finds a secret — which blocks the
merge.

The recurring false-positive class in THIS repo: **sops-encrypted secret
files** (`nix-config/**/secrets/*.yaml`). Their `ENC[AES256_GCM,data:…,iv:…,
tag:…,type:str]` payloads are legitimately encrypted, committed by design (the
house secretspec/sops pattern), and periodically trip detectors (e.g. generic
password / basic-auth heuristics on high-entropy base64). Agents must be able
to triage these incidents themselves — inspect, confirm ciphertext, mark
false-positive — unblocking the required check without the owner clicking
through the dashboard, while the actual state change stays behind the human
ask gate (§5.3).

## 2. What exists now

| Piece                                       | Where                                                                                                       | Auth                                            | State                                                                                                                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Python app flake pkg `ggmcp`                | `modules/ai/mcp-gitguardian/package.nix` (builds upstream v1.0.1 from its own `uv.lock`; x86_64-linux only) | n/a (library server)                            | **built + smoke-tested** (initialize handshake answered; `PERSONAL_ACCESS_TOKEN_ENV_VAR` mode; loud 401 on invalid token)                                                |
| Wrapper flake pkg `mcp-gitguardian`         | same file (token file→env, HARD-PINNED `ENABLE_LOCAL_OAUTH=false` + `unset MCP_PORT`, stdio)                | GitGuardian PAT, resolved at exec (env or file) | **built + smoke-tested** (clean 3-line failure without token; handshake with token FILE)                                                                                 |
| opencode entry (workstation)                | `modules/ai/ai-opencode/mcp.nix` (`mcp.servers.gitguardian` + HM sops secret `gg_api_token`)                | token FILE path via `environment`               | **declared, pathExists-GATED** — absent from `opencode.json` until `modules/ai/mcp-gitguardian/secrets/nixos.yaml` exists (verified: `["1password","github","grafana"]`) |
| Permission rules (reads allow / writes ask) | `modules/ai/ai-opencode/permissions.nix` (`askGitguardianCatchall` + `allowGitguardianReads`)               | n/a                                             | **declared** — flat-array proof §6.3                                                                                                                                     |
| — inherited by t3code                       | (none — t3's opencode driver spawns `opencode serve` with `extendEnv:true`)                                 | same                                            | automatic (`docs/mcp-servers.md` §3)                                                                                                                                     |
| openclaw entry (mini)                       | —                                                                                                           | —                                               | **deliberately NOT wired** — mini's agent does not triage GitGuardian incidents (the required check gates the workstation merge flow; same reasoning as mcp-github)      |
| SecretSpec declarations                     | `modules/ai/mcp-gitguardian/secretspec.toml` (profile `nixos`, extends-rooted)                              | n/a (declaration only)                          | **declared; NOT provisioned** — `secrets-check nixos` reports this secret missing until §4 runs                                                                          |

## 3. Design decisions

### 3.1 Research findings (ggmcp v1.0.1, verified 2026-12-11)

- **Stack:** Python ≥3.11, hatchling build backend, uv-managed (`uv.lock` is
  the canonical dependency lock; `.python-version`, `mise.toml`). Entry point:
  console script `gg-mcp-server` → `gg_mcp_server.run:run_mcp_server` —
  **stdio when `MCP_PORT` is unset**, HTTP/uvicorn otherwise. FastMCP-based
  (`fastmcp~=4.1`, which builds on MCP Python SDK v2).
- **Distribution:** NOT on PyPI (upstream `PUBLISHING.md`: the
  `publish-to-pypi` job is `if: false`), NOT in nixpkgs (checked
  `repos/nixpkgs-unstable` + `nixpkgs-26.05` `pkgs/by-name/gg/` — only
  `ggshield`). Official channels: GitHub source, `uvx --from git+…`, and the
  `ghcr.io/gitguardian/mcp-server` Docker image (HTTP/self-hosting oriented).
- **Auth:** `GITGUARDIAN_PERSONAL_ACCESS_TOKEN` env VALUE (no `_FILE` form —
  `src/gg_api_core/settings.py`; read fresh from the process env per client
  construction, but process env is fixed at spawn → rotation needs a server
  restart). `GITGUARDIAN_URL` defaults to `https://dashboard.gitguardian.com`.
  **`ENABLE_LOCAL_OAUTH` defaults to TRUE when unset** — a headless agent
  server would start an interactive browser login flow (and mint a new PAT per
  login) on the first unauthenticated call; the wrapper HARD-PINS
  `ENABLE_LOCAL_OAUTH=false` — not env-overridable (PR #19 review) — and
  `unset`s `MCP_PORT` so an ambient value cannot flip the transport to HTTP
  (smoke-tested: unset ⇒ `Starting GitGuardian MCP server in LOCAL_OAUTH_FLOW
  mode` + OAuth attempt with no stdio response; `false` ⇒
  `PERSONAL_ACCESS_TOKEN_ENV_VAR` mode, clean 401 JSON-RPC error on a bad
  token).
- **Tool surface:** 45 tools registered in `src/gg_mcp_server/register_tools.py`
  (full inventory §5). Each declares `required_scopes`; the
  `ScopeFilteringMiddleware` (`src/gg_api_core/mcp_server.py`) **hides every
  tool the token's scopes cannot satisfy** — the token is the real fence, like
  the GitHub PAT in `docs/github-mcp.md` §2.
- **Triage vocabulary:** GitGuardian has no "mark false positive" endpoint —
  the false-positive action IS `ignore_internal_incident` with
  `ignore_reason="false_positive"` (other reasons: `test_credential`,
  `low_risk`, `invalid`; `src/gg_api_core/tools/incident_status.py`). This
  exactly mirrors the GitHub check-run "Skip: false positive" button, which
  the official docs describe as "akin to ignoring the associated incident".
  `resolve_*` is for REMEDIATED real secrets (requires `secret_revoked` /
  `resolve_reason` from the user) — not for false positives.

### 3.2 Token scopes (the fence)

The PAT carries **exactly two scopes**:

| Scope             | Why                                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| `incidents:read`  | list/count/get incidents + occurrences + locations, detectors, remediation workflow (the read tools) |
| `incidents:write` | `ignore_internal_incident` (the false-positive action) + audit comments on the incident              |

Deliberately NOT granted: `scan` (the agent must not ship file contents to the
GG scan API — GitGuardian already scans the repo itself), `secrets:write`
(`revoke_secret` reaches OUTSIDE GitGuardian into the secret's provider —
owner-only, never an agent call), `honeytokens:*`, `incidents:share` (external
share links), `members:read`/`teams:read`/`sources:read`/`custom_tags:read`
(not needed by the triage loop). Without those scopes the corresponding tools
are invisible to the agent entirely (§5.2).

### 3.3 Packaging choice — upstream `uv.lock` wheelhouse FOD (not nixpkgs composition, not Docker, not uvx)

ggmcp's locked runtime closure (68 pinned requirements → **66 wheels** in
the wheelhouse; 2 are platform-marker exclusions on Linux —
`httpx2-jsfetch` is emscripten-only, `pywin32` win32-only) needs
**`fastmcp==4.2.5`** while nixpkgs-unstable carries **fastmcp 3.4.7** (a
different major of a fast-moving framework), and the closure contains
packages nixpkgs does not have at all (`fastmcp-slim` 4.x). Composing from
nixpkgs would mean maintaining a fastmcp 4.x fork plus a version cascade
in-repo — rejected as the least maintainable option. Instead:

1. **`ggmcp-wheels` FOD** — `uv export --frozen` over the pinned tag's own
   `uv.lock`, then `pip download` of every locked runtime wheel
   (hash-verified against the lock; dev groups and the `sentry` extra
   excluded; Windows-marker deps skipped on Linux). ONE fixed-output hash
   covers the whole closure; the versions are exactly what upstream CI tests.
2. **`ggmcp` = `buildPythonApplication`** — hatchling builds the wheel from
   the fetched source; the locked wheels install into `$out` ahead of it via
   the same PyPA `installer` nixpkgs uses (no dependency resolution, so the
   `pyproject.toml` pins never touch the network or nixpkgs).
   `dontCheckRuntimeDeps` disables nixpkgs' Requires-Dist-vs-nixpkgs
   cross-check — the lock file, not nixpkgs, is the dependency source of
   truth here; `pythonImportsCheck` (`gg_api_core`, `gg_mcp_server`) is the
   stronger end-to-end proof.

Consequences: platform-pinned to **x86_64-linux** (the FOD downloads
cp314/manylinux wheels for the nixpkgs-unstable `python3` — 3.14.10 today —
which is also the only consuming platform; same posture as `mcp-github`).
A nixpkgs `python3` minor bump changes the wheel selection and the FOD hash
together — expected, one fakeHash refresh. NOT vendored as a `repos/`
submodule: the fetchFromGitHub tag+hash pin is self-sufficient for the build,
and ggmcp is not a "reference-browsable upstream" in the AGENTS.md sense
(bump verification reads the fetched source in the store); the `repos/` table
gains no row. Bump procedure: change `version`, refresh `src.hash` +
`outputHash` (fakeHash flow), re-verify tool names in `permissions.nix`
against the new tag's `register_tools.py`, re-run §6.1.

Rejected alternatives for the runtime: the **hosted remote MCP**
(`https://mcp.gitguardian.com/mcp`) unpins the version and uses browser OAuth
(un-headless; each login mints a new PAT) — contrary to `docs/mcp-servers.md`
§4.1's local-stdio house pattern; the **ghcr Docker image** is
HTTP/multi-tenancy oriented, tag-mutable, and would put podman in the stdio
spawn path; **`uvx --from git+…`** at spawn time fetches unhashed code at
runtime — no supply-chain pin.

### 3.4 Secret delivery

Identical shape to `mcp-github` (§2 there): sops file
`modules/ai/mcp-gitguardian/secrets/nixos.yaml`, key `gg_api_token`; HM sops
secret at `~/.config/sops-nix/secrets/gg_api_token` (sops-nix defaults: mode
**0400**, owner **jacob**); `opencode.json` carries only the NON-secret file
PATH (`environment.GITGUARDIAN_TOKEN_FILE`); the wrapper reads the file and
exports the VALUE into the server child's env alone. Resolution order:
(a) `GITGUARDIAN_PERSONAL_ACCESS_TOKEN` already set (manual runs/tests) →
(b) `GITGUARDIAN_TOKEN_FILE` → (c) the HM sops-nix default path.

### 3.5 Enable gate — `pathExists`, i.e. `gitguardianMcpEnabled ≡ hasGitguardianToken`

The siblings' gate IS the enable flag: `builtins.pathExists
../mcp-gitguardian/secrets/nixos.yaml`, default **false** while unprovisioned.
sops-nix validates `sopsFile` at eval time, so an unconditional declaration
would hard-fail activation pre-token; with the gate, evaluation stays green,
the secret declaration is inert, and `gitguardian` is simply absent from
`opencode.json` (verified §6.2). Committing the encrypted file flips the gate
— no code edit needed.

## 4. Owner manual steps (in order)

### 4.1 GitGuardian — personal access token

1. Dashboard → **API → Personal Access Tokens**
   (<https://dashboard.gitguardian.com/api/personal-access-tokens>) →
   **Create token**.
2. Name: **`homelab-agent-mcp`**. Expiry: **3 months** (calendar-rotate like
   the GitHub author PAT; GitGuardian mails a warning 5 days before expiry).
3. Scopes (the creation dialog's scope list — select EXACTLY):
   **`incidents:read`** and **`incidents:write`**. Nothing else — in
   particular NO `scan`, NO `secrets:write`, NO `honeytokens:*`, NO
   `incidents:share` (§3.2).
4. **Create token** and copy it NOW (shown once).

Notes: a PAT is tied to the creating user (jacob's GitGuardian account) and
its workspace visibility; GitGuardian allows 5 PATs per user; workspace
Managers can revoke any member's PAT from the same page.

### 4.2 Workstation secret (owner only — agents never run sops or see the value)

```sh
mkdir -p nix-config/modules/ai/mcp-gitguardian/secrets
sops nix-config/modules/ai/mcp-gitguardian/secrets/nixos.yaml
# the root .sops.yaml creation rule (secrets/<dir>/<file>.yaml) already covers
# this path — it encrypts to all host age keys on save.
# add key (flat, lowercase — match secretspec verbatim):
#   gg_api_token: "<paste the homelab-agent-mcp token>"
git add nix-config/modules/ai/mcp-gitguardian/secrets/nixos.yaml && git commit  # ciphertext only
```

> **QUOTE the value.** sops stores unquoted all-digit strings as `type:int`
> and sops-install-secrets rejects non-string values — this has bitten the
> repo twice (`docs/yubikey-client-cert-runbook.md`). GitGuardian tokens are
> alphanumeric, but quoting is the house rule regardless.

Committing the file OPENS the pathExists gate: the next `home-manager switch`
declares the HM sops secret and adds `gitguardian` to
`~/.config/opencode/opencode.json`.

### 4.3 1Password recovery backup

Per `docs/1password-agent-integration.md` §4 conventions — value via stdin so
it never hits shell history:

```sh
printf '%s' "$TOKEN" | op item create --category 'Secure Note' \
  --title 'secretspec/homelab/nixos/gg_api_token' notesPlain=-
```

### 4.4 Deploy

```sh
home-manager switch --flake ~/git/homelab#jacob@nixos
```

Workstation only — no fleet host is touched by this feature (mini is not
wired). opencode picks up the new `opencode.json` on next start; T3's
opencode driver on the next `opencode serve` spawn (or T3 **Settings →
Providers → Refresh provider status**).

## 5. Tool inventory and permissions (verified against v1.0.1 `register_tools.py`, 2026-12-11)

### 5.1 Full upstream surface — read vs write

**READ (20):**

| Tool                               | Required scope                  | Visible with our PAT | opencode permission                                  |
| ---------------------------------- | ------------------------------- | -------------------- | ---------------------------------------------------- |
| `get_my_identity`                  | (none)                          | yes                  | **allow**                                            |
| `list_internal_incidents`          | `incidents:read`                | yes                  | **allow**                                            |
| `count_internal_incidents`         | `incidents:read`                | yes                  | **allow**                                            |
| `list_internal_occurrences`        | `incidents:read`                | yes                  | **allow**                                            |
| `get_internal_incident`            | `incidents:read`                | yes                  | **allow**                                            |
| `list_internal_incident_locations` | `incidents:read`                | yes                  | **allow**                                            |
| `get_gitguardian_resource`         | `incidents:read`                | yes                  | **allow**                                            |
| `get_remediation_workflow`         | `incidents:read`                | yes                  | **allow**                                            |
| `list_detectors`                   | `incidents:read`                | yes                  | **allow**                                            |
| `list_public_incidents`            | `incidents:read`                | yes                  | ask (not our workflow)                               |
| `get_public_incident`              | `incidents:read`                | yes                  | ask (not our workflow)                               |
| `list_public_occurrences`          | `incidents:read`                | yes                  | ask (not our workflow)                               |
| `scan_secrets`                     | `scan`                          | NO (scope hidden)    | ask (ships CONTENTS to the GG API — never allowlist) |
| `list_sources`                     | `sources:read`                  | NO                   | ask                                                  |
| `list_custom_tags`                 | `custom_tags:read`              | NO                   | ask                                                  |
| `list_members` / `get_member`      | `members:read`                  | NO                   | ask                                                  |
| `list_internal_incident_members`   | `incidents:read`+`members:read` | NO                   | ask                                                  |
| `list_internal_incident_teams`     | `incidents:read`+`teams:read`   | NO                   | ask                                                  |
| `list_honeytokens`                 | `honeytokens:read`              | NO                   | ask                                                  |

**WRITE / TRIAGE (25) — ALL ask-gated, none allowlisted:**

| Tool group                                                               | Required scope      | Visible with our PAT |
| ------------------------------------------------------------------------ | ------------------- | -------------------- |
| `resolve_/ignore_/reopen_internal_incident`                              | `incidents:write`   | yes → **ask**        |
| `resolve_/ignore_/reopen_public_incident`                                | `incidents:write`   | yes → **ask**        |
| `assign_/unassign_internal_incident`, `assign_/unassign_public_incident` | `incidents:write`   | yes → **ask**        |
| `add_/remove_internal_incident_custom_tag` (+ public)                    | `incidents:write`   | yes → **ask**        |
| `set_internal_incident_severity` (+ public)                              | `incidents:write`   | yes → **ask**        |
| `add_/edit_internal_incident_comment` (+ public)                         | `incidents:write`   | yes → **ask**        |
| `create_internal_incident_code_fix_request` (OPENS PULL REQUESTS)        | `incidents:write`   | yes → **ask**        |
| `create_/revoke_public_incident_share_link`                              | `incidents:share`   | NO (scope hidden)    |
| `generate_honeytoken`                                                    | `honeytokens:write` | NO                   |
| `revoke_secret` (revokes at the PROVIDER — irreversible)                 | `secrets:write`     | NO                   |

### 5.2 Three independent fences

1. **Token scopes** (server-side, strongest): 12 of 45 tools are invisible
   (8 reads + 4 writes) — everything outside
   `incidents:read`/`incidents:write`.
2. **opencode permissions** (workstation): catch-all `ask "gitguardian_*"`
   with the 9 internal-incident READ tools allowlisted after it (findLast —
   last match wins; `permissions.nix`). Every visible write — and
   `scan_secrets` and the public-monitoring reads even if scopes were ever
   widened — prompts the human.
3. **Upstream tool semantics**: the triage tools' own descriptions instruct
   the agent that `ignore_reason`/`secret_revoked` "must come from the user:
   ask, do not choose".

### 5.3 The unblocking loop — does the check clear when the incident is ignored?

**Answer (confidence: MEDIUM — verify empirically on the first live
incident):** closing the incident is necessary but the docs do NOT clearly
promise that an already-`Failed` check run flips to green by itself.

Documented facts (all checked 2026-12-11):

- Official docs (_Detect secrets in GitHub PRs_, updated 2026-10-14): the
  check-run table shows each incident's status, and **"if secret incidents
  are closed on the GitGuardian dashboard, they will no longer be raised by
  GitHub checkruns"** — future tense: a RE-RUN (or new push) will not raise
  closed incidents.
- The dashboard's **GitHub check runs** page (Perimeter → Internal monitoring
  → GitHub check runs) exposes explicit **Re-run** and **Skip** actions per
  run — "Re-run a check run, for example after remediating the detected
  secrets".
- 2026.10 SaaS release notes: the public API gained endpoints to **find the
  check runs that reported an incident and skip a blocking one** "so your own
  approval flow can unblock a pull request" — the fact that a separate SKIP
  call exists implies ignore-alone was not considered sufficient to flip the
  run. **ggmcp v1.0.1 exposes NO check-run tools**, so that API path is not
  available through this server.
- The GitHub-UI skip buttons ("Skip: false positive" etc.) mark the run
  Skipped and ignore the incident in one action — but they require a human
  click on the PR page.

**Runbook stance:** after the ask-gated `ignore_internal_incident`, verify
with `gh pr checks`. If the context is still red: (a) **Re-run** from the
dashboard's GitHub-check-runs page (owner click), or (b) push any new commit
to the PR branch (re-triggers the check run, which will no longer raise the
ignored incident). Record what actually happened on the FIRST live incident
in this file and upgrade this section from "verify empirically" to the
observed behavior.

## 6. Verification

### 6.1 Stdio smoke (works pre-provisioning with a placeholder token file)

```sh
W=$(nix build .#packages.x86_64-linux.mcp-gitguardian --no-link --print-out-paths)/bin/mcp-gitguardian
echo "dummy-invalid-token" > /tmp/gg-token-test
( printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 6 ) \
  | GITGUARDIAN_TOKEN_FILE=/tmp/gg-token-test "$W" 2>/dev/null \
  | jq -c 'select(.id==1) | .result.serverInfo | {name, version}'
# expect: {"name":"GitGuardian","version":"1.0.1"}
```

Observed 2026-12-11 (v1.0.1): `initialize` answers; `tools/list` with the
dummy token returns the loud JSON-RPC error `GitGuardian API returned 401 for
https://api.gitguardian.com/v1/api_tokens/self` and stderr logs
`authentication_mode: PERSONAL_ACCESS_TOKEN_ENV_VAR` — the desired failure
posture. Same gotcha as github-mcp: keep stdin open (`sleep`) or replies are
dropped at EOF. With the REAL token, `tools/list` returns the 33 visible
tools (§5.1) — re-enumerate after every version bump.

**Clean failure without any token:** `$W </dev/null` (no
`GITGUARDIAN_PERSONAL_ACCESS_TOKEN`, no readable file) → three-line guidance
error on stderr, exit 1 (verified).

**Headless proof (why the wrapper exists):** running the UNWRAPPED
`gg-mcp-server` with a token-file env but WITHOUT `ENABLE_LOCAL_OAUTH=false`
logs `LOCAL_OAUTH_FLOW mode` → `No stored token, triggering OAuth flow` →
`Starting interactive OAuth authentication flow...` and answers nothing on
stdio (verified 2026-12-11). The wrapper's hard-pinned `false` (and
`unset MCP_PORT`) prevent an agent server from hanging on a browser login,
silently minting PATs, or being flipped to HTTP by an ambient env var.

### 6.2 Rendered config (gate closed — current state)

```sh
nix build '.#homeConfigurations.jacob@nixos.config.xdg.configFile."opencode/opencode.json".source' \
  --no-link --print-out-paths | xargs jq '.mcp.servers | keys'
# verified 2026-12-11 (pre-provisioning): ["1password","github","grafana"]
# after §4.2's file is committed: + "gitguardian"
```

`nix eval .#homeConfigurations.jacob@nixos.config.home.activationPackage.drvPath`
succeeds WITHOUT the secret file existing (verified — the pathExists gate).

### 6.3 Permissions flat-array + ordering proof

```sh
nix eval --json '.#homeConfigurations.jacob@nixos.config.programs.opencode.settings.permissions' \
  | jq -e 'if type=="array" and all(.[]; type=="object") then "FLAT" else "NESTED" end'
```

Verified 2026-12-11 on the rebased tree (base `e7ff8f2efe` — PR #17 moved
the catch-all asks to the FRONT and the allows AFTER them under findLast):
**FLAT, 92 rules**; `ask gitguardian_* *` at index 4 (with the other
lane-default catch-alls), the nine `allow gitguardian_<read-tool> *` rules at
74–82 (after `allowShellPrograms`), i.e. allows AFTER the catch-all ask.
A verbatim port of the deployed evaluator (`permission.ts` `evaluate()`
findLast + `util/wildcard.ts` `Wildcard.match`) run against the emitted rule
list confirms the traces: every read tool → allow; `ignore_/resolve_/reopen_
internal_incident`, `add_internal_incident_comment`,
`create_internal_incident_code_fix_request`, `scan_secrets`, the public-
monitoring reads, `revoke_secret`, and an arbitrary future `gitguardian_*`
tool → ask (each matches ONLY the catch-all); the #17 shell-lane ordering is
left intact (`git status`→allow, `agent-git push`→ask, `sops`/`sudo`→deny).

### 6.4 Post-provisioning (owner, after §4)

1. New opencode session → `/mcp` shows `gitguardian` connected.
2. Ask the agent to call `get_my_identity` → shows the token's scopes
   (`incidents:read`, `incidents:write`) and jacob's role — proves auth AND
   the scope fence end-to-end without writing anything.
3. `list_internal_incidents` on the workspace (read-only).
4. t3code: Settings → Providers → Refresh provider status; the tools appear.

## 7. False-positive triage workflow (agent-facing)

When `GitGuardian Security Checks` blocks a PR:

1. **Locate the incident.** `gh pr checks` / the PR page → the check run's
   findings table lists incident IDs + dashboard links (or the PR comment
   posted by the App).
2. **Resolve the reference.** `get_gitguardian_resource` with the incident
   link/ID → the internal incident (allowlisted).
3. **Inspect.** `get_internal_incident` (detector, validity, occurrences) +
   `list_internal_occurrences` with `incident_id` (file paths, lines)
   (allowlisted).
4. **Confirm the false positive in the working tree.** Read the flagged
   file/line: for the sops class it must be a `nix-config/**/secrets/*.yaml`
   (or sibling sops file) whose flagged span lies inside an
   `ENC[AES256_GCM,data:…,iv:…,tag:…,type:str]` value — i.e. ciphertext
   committed BY DESIGN. If the flagged content is a PLAINTEXT secret, STOP:
   this is a true positive — do not ignore; follow the remediation workflow
   (`get_remediation_workflow`), rotate/revoke via the owner, and treat the
   incident as `resolve` territory (which requires the owner's
   `secret_revoked` answer anyway).
5. **Mark (ASK-GATED — the human approves the prompt).**
   `ignore_internal_incident` with `incident_id` and
   `ignore_reason="false_positive"`; optionally
   `add_internal_incident_comment` with the audit note (e.g. "sops
   ENC[AES256_GCM] ciphertext in <path>, committed by design — house
   secretspec pattern; see docs/gitguardian-mcp.md"). Upstream semantics: the
   reason must come from the user; `changed=false` in the result means the
   incident already was ignored. Ignored incidents are NOT reopened by new
   occurrences (documented) — so ignore ONLY genuine ciphertext false
   positives, never a real secret as "low_risk".
6. **Verify the check clears.** `gh pr checks` → if `GitGuardian Security
   Checks` is still red, apply §5.3 (dashboard Re-run or a fresh push) and
   record the observed behavior in §5.3.

## 8. Rotation / revocation

- **Rotation (90-day expiry):** create the new PAT (§4.1) → `sops` edit
  (§4.2) → commit → `home-manager switch`. The wrapper re-reads the file at
  every server START; a RUNNING MCP server keeps the old value in its process
  env — after rotating, restart opencode / reconnect the server (`/mcp`).
  Expiry surfaces as 401s (`GitGuardian API returned 401 for
  …/api_tokens/self`) in tool calls.
- **Revocation (compromise):** dashboard → API → Personal Access Tokens →
  revoke `homelab-agent-mcp` (immediate; all agent calls 401), then rotate.
  Audit what the token did: the incident timelines (`get_internal_incident`
  `with_history=true`) and the dashboard audit log record status changes.
- **Deprovisioning:** deleting the GitGuardian user deletes their PATs.

## 9. Failure modes

| Symptom                                                                       | Cause / fix                                                                                                                                                                        |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wrapper exits 1: "no GitGuardian API token available"                         | Gate open (sops file committed) but HM switch not run, or secret unreadable → `home-manager switch`, check `~/.config/sops-nix/secrets/gg_api_token` (0400 jacob)                  |
| Wrapper exits 1: "token file … is empty"                                      | sops key saved empty (or non-string — the QUOTED rule §4.2) → re-edit                                                                                                              |
| `tools/list` / every call: `GitGuardian API returned 401 …`                   | Token invalid/expired/revoked → §8                                                                                                                                                 |
| A needed tool is MISSING from the tool list                                   | Scope fence working as designed (§5.2) — `get_my_identity` shows the token's scopes; do NOT widen scopes without re-running the §3.2 decision                                      |
| Server hangs at startup, no stdio response, browser opens                     | the wrapper HARD-PINS `ENABLE_LOCAL_OAUTH=false` — this can only happen if the wrapper was BYPASSED (server run directly); check for stray PATs named "MCP Token" in the dashboard |
| Server speaks HTTP instead of stdio                                           | `MCP_PORT` in the ambient env — the wrapper `unset`s it; only possible if the wrapper was bypassed                                                                                 |
| `secrets-check nixos` reports `gg_api_token` missing                          | Expected pre-provisioning state (same as grafana/github rollout) — Nix evaluation stays green via the pathExists gate                                                              |
| nix build fails with "hash mismatch in fixed-output derivation …ggmcp-wheels" | Expected after a version bump or a nixpkgs python3 minor bump — refresh `outputHash` (fakeHash flow), see §3.3                                                                     |

## 10. REJECTED ALTERNATIVES

- **(a) Blanket `.gitguardian.yml` path-ignores on the secrets dirs**
  (`ignored_paths: ["nix-config/**/secrets/"]`). REJECTED, twice over:
  1. A mistakenly committed PLAINTEXT value in those exact files must still
     be caught — that is the whole point of the backstop; a path-ignore turns
     the repo's highest-risk files (they sit next to real secrets by design)
     into a blind spot.
  2. It would not even unblock anything: the GitHub App's check runs do NOT
     read `.gitguardian.yml` — that file configures ggshield local/CI scans,
     while the App "scans server-side, configured only in the dashboard"
     (official docs, _Detect secrets in GitHub PRs_ → Overview; empirically
     corroborated by a third-party incident report — artifact-keeper#3418 —
     where an `ignored_paths` match still produced a red required check).
- **(b) Removing `GitGuardian Security Checks` from the required ruleset
  contexts.** REJECTED: it is the ruleset's automated secrets backstop — the
  only machine gate that catches a plaintext secret before merge (the
  reviewer lane reviews code, not entropy). False positives are a triage
  problem, not a reason to disarm the check; this runbook + ask-gated writes
  solve the triage without weakening the gate.
- **(c) Hosted remote MCP / Docker image / uvx-at-spawn** — see §3.3
  (unpinned version, browser OAuth, mutable tags, unhashed runtime fetch).
- **(d) Composing ggmcp from nixpkgs python-modules** — see §3.3 (fastmcp
  major-version gap + missing closure packages ⇒ in-repo fork maintenance).
- **(e) Vendoring ggmcp as a `repos/` submodule** — the build only needs the
  fetchFromGitHub tag+hash pin; a submodule would add checkout weight without
  serving the "browsable pinned upstream" purpose of the `repos/` table
  (bump verification reads the fetched store source). Revisit if ggmcp joins
  nixpkgs (then the package can switch to `pkgs.<name>` like mcp-grafana /
  mcp-github did).
