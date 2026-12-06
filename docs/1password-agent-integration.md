# 1Password Agent Integration — Runbook

> Owner feature #3. Status: **declarations landed, provisioning pending** (2026-12-06).
> This runbook covers what was built, the exact manual steps to turn it on, how agents
> use it, audit expectations, and what Phase 4 of the SecretSpec migration will change.
> Pattern for adding MCP servers to the three agent stacks: `docs/mcp-servers.md`.

## 1. What exists now

| Piece                                       | Where                                                                                                                                                          | Auth                                                | State                                                                                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Official Environments MCP relay (stdio)     | flake pkg `onepassword-mcp` (`modules/ai/mcp-1password/package.nix`; patchelf wrapper over the desktop-app-bundled binary that nixpkgs 26.05 leaves unpatched) | running 1Password desktop app                       | **declared for opencode** (`modules/ai/ai-opencode/mcp.nix`); app toggle OFF (§3.1)                                                   |
| — inherited by T3 Code                      | (none — t3's opencode driver spawns `opencode serve` with `extendEnv:true`)                                                                                    | same                                                | automatic (§3 of docs/mcp-servers.md)                                                                                                 |
| Community SA-token MCP server (stdio)       | flake pkg `onepassword-mcp-sa` (`@takescake/1password-mcp` 5.1.1, Apache-2.0, SLSA provenance, official `@1password/sdk` WASM core)                            | `OP_SERVICE_ACCOUNT_TOKEN`                          | **declared for openclaw, gated OFF** (`onepasswordMcpEnabled` in `modules/ai/ai-openclaw/service.nix`) — no vault/SA/token exists yet |
| SecretSpec 1Password provider — desktop app | `modules/ai/mcp-1password/secretspec.toml` (`op_homelab_dev = "onepassword://homelab-dev"`, profile `op-pilot`)                                                | desktop app via `op` CLI (integration already ON)   | **declared**; verified the provider reaches the app's authorization prompt (2026-12-06); vault `homelab-dev` not created yet          |
| SecretSpec 1Password provider — SA token    | root `nix-config/secretspec.toml` `host_op_* = "null://"` placeholders                                                                                         | `onepassword+token://` + provider credentials / env | **Phase 4** (§7) — untouched by this change                                                                                           |
| mini SA-token secret declaration            | `modules/ai/ai-openclaw/secretspec.toml` → `op_service_account_token` (sops-only chain)                                                                        | n/a (bootstrap secret)                              | **declared; NOT provisioned** — `secrets-check mini` reports exactly this one secret missing until §3.4 adds the sops key             |

Why two different MCP servers: 1Password ships exactly ONE official MCP server — the
**Environments relay** bundled with the desktop app (`share/1password/onepassword-mcp`,
documented as the `1password-mcp` PATH alias). It manages 1Password **Developer
Environments** (8 tools: `authenticate`, `list_environments`, `create_environment`,
`rename_environment`, `list_variables`, `append_variables`, `create_local_env_file`,
`list_local_env_files`) and **by design never returns secret values** to the model. It
requires the running desktop app (local IPC + parent-process verification + per-Environment
authorization prompts), so it cannot serve headless mini, and it has **no service-account
mode** (verified against the binary: no SA-token support; upstream: "Remote-only MCP
clients aren't currently supported"). There is no `op mcp` subcommand (op CLI 2.34.0) and
nixpkgs packages no MCP server. For headless mini the only maintained option is the
community `@takescake/1password-mcp` (SA token, vault/item tools, metadata-by-default
reads, `OP_MCP_ALLOWED_VAULTS` fence) — pinned by hash with npm provenance.

## 2. Agent usage (once provisioned)

### 2.1 opencode / T3 on the workstation (official Environments relay)

The agent can, with a desktop-app authorization prompt per Environment (approval holds
until the app locks):

- `list_environments` / `create_environment` / `rename_environment` — manage project
  Environments;
- `append_variables` — **provision secrets INTO 1Password** (name+value+concealed; the
  value transits the tool call but is never read back);
- `list_variables` — see variable NAMES only;
- `create_local_env_file` / `list_local_env_files` — mount an Environment's secrets as a
  local `.env` (in-memory FIFO) for builds/tests — the sanctioned way to get values into
  a process without them entering model context.

Check status inside an opencode session via its MCP panel (`/mcp`); the server also
publishes `getting-started` and `environments-guide` documentation resources. T3 Code
sessions see the same server through inheritance — after config changes use
**Settings → Providers → Refresh provider status** in T3.

**Note:** the relay exposes Environments only, NOT general vault items — that is
1Password policy ("will not use MCP to expose raw credentials"). For reading/resolving
fleet secrets, agents use **SecretSpec** (§2.3), not MCP.

### 2.2 openclaw on mini (community SA server, gated)

Tool allowlist (least privilege, `toolFilter` in `service.nix`): `vault_list`,
`item_list`, `item_lookup`, `op_check_ref`, `note_create`, `password_create`,
`password_update`, `item_edit`. Excluded on purpose: value-revealing tools
(`item_get`/`password_read` can return plaintext with `reveal:true`, `op_run` executes
commands with injected secrets) and destructive ones (`item_delete`/`item_archive`).
The SA token itself is scoped to vault `homelab-mini` in the web UI, and
`OP_MCP_ALLOWED_VAULTS=homelab-mini` is a second fence. Owner-tunable.

### 2.3 SecretSpec (the provisioning/resolution path)

Fleet manifest `nix-config/secretspec.toml` keeps `require_reason = "agents"`: every
agent-initiated resolution must state `--reason "…"` (or `SECRETSPEC_REASON`), recorded
in the audit log. From `nix-config/` (or the devshell helper `secrets-check <profile>
[--scope <svc>] [--reason …]`):

```sh
secretspec check  --profile op-pilot --reason "why"          # resolve/verify declarations
secretspec get    <name> --profile <p> --reason "why"        # print one value (avoid in agent transcripts)
secretspec run    --profile <p> [--scope <s>] --reason "why" -- <cmd>   # inject into child env
secretspec set    <name> --profile <p> --reason "why"        # store (prompts hidden; writes through the profile's chain)
secretspec import onepassword --profile <p> --scope <s> --reason "why"  # copy MISSING values into 1Password (Phase 4)
```

Provider mechanics (verified against `repos/secretspec` v0.21.1,
`secretspec/src/provider/onepassword.rs`):

- `onepassword://[account@]vault` → desktop-app auth: the provider shells out to `op`
  and strips `OP_SESSION_*` so expired sessions fall back to the app's unlock (needs
  Settings → Developer → **Integrate with 1Password CLI** — already ON on nixos).
- `onepassword+token://vault` → service account: the token comes from provider
  credentials (`secretspec config provider login <alias>`, keyring-backed) or
  `OP_SERVICE_ACCOUNT_TOKEN` — **never from the URI** (embedding one is a hard error).
- Convention storage: Secure Note titled `secretspec/{project}/{profile}/{key}` (fleet
  project = `homelab`) with fields project/key/value, tags `automated` + project;
  `ref = { item, field, vault, section }` addresses pre-existing items in place.
- `SECRETSPEC_OPCLI_PATH` overrides the `op` binary if ever needed.

## 3. Owner manual steps (in order)

### 3.1 Workstation — enable the MCP integration in the desktop app

1Password 8 desktop → **Settings → Developer → "Integrate with MCP clients"** (verified
2026-12-06: `developers.cliSharedLockState.enabled=true` — CLI integration already on;
`developers.mcpIntegration.enabled=false` — this toggle is the missing piece). Then quit
and reopen the app. If the checkbox is absent, the account lacks the
`ai-local-mcp-server` feature flag (Enterprise: Policies → Agentic permissions → Local
MCP server). Do NOT hand-edit `~/.config/1Password/settings/settings.json` — the keys
are signature-verified by the app.

### 3.2 Workstation — create the dev vault + run the pilot round-trip

1. Web UI (or desktop app): create vault **`homelab-dev`** (human/dev + pilot use —
   migration plan §4.4). Personal/Private vaults cannot be shared with service accounts,
   so a dedicated vault is required.
2. From the workstation (desktop app unlocked; agents must pass `--reason`):

   ```sh
   cd nix-config
   secretspec set pilot_op_desktop_roundtrip --profile op-pilot \
     --reason "1Password desktop-app provider pilot (feature #3)"
   # → prompts for the value hidden; writes Secure Note
   #   "secretspec/homelab/op-pilot/pilot_op_desktop_roundtrip" into homelab-dev.
   #   First op call pops an approval prompt in the desktop app — approve it.
   secretspec check --profile op-pilot --reason "pilot verification"
   secretspec run --profile op-pilot --reason "pilot verification" -- \
     sh -c 'test -n "$pilot_op_desktop_roundtrip" && echo "resolved OK (value not printed)"'
   ```

3. Expected: `check` reports 1/1 resolved; the runbook command prints `resolved OK`.
   (Before step 1–2, `check --profile op-pilot` fails with "authorization prompt
   dismissed" or "vault not found" — that was the as-built verification state on
   2026-12-06.)

### 3.3 Workstation — deploy + verify the opencode/T3 MCP entry

```sh
home-manager switch --flake ~/git/homelab#jacob@nixos   # (or the usual nixos rebuild)
```

Then start an opencode session → `/mcp` should show server `1password` (status
connected once the app approves; the FIRST tool call per Environment triggers a desktop
authorization prompt). In T3: Settings → Providers → Refresh provider status. Smoke test
without any client: the handshake in `docs/mcp-servers.md` §5 against
`$(nix build .#packages.x86_64-linux.onepassword-mcp --print-out-paths)/bin/1password-mcp`.

### 3.4 mini — vault + service account + sops key + flag flip

1. Web UI: create vault **`homelab-mini`**.
2. Web UI: **Developer → Service Accounts** (or Infrastructure directory) → create SA
   `openclaw-mini`: grant ONLY `homelab-mini` with **Read Items + Write Items** (add
   `share_items` only if agents must create share links). Set an expiry if desired;
   permissions/vault access are immutable — recreate to change. Copy the token ONCE.
3. Back up the token itself: save it as an item in your PERSONAL vault (e.g. "SA
   openclaw-mini token") — a lost token means recreating the SA.
4. On the workstation (owner — agents must never run sops or see the value):

   ```sh
   sops nix-config/modules/ai/ai-openclaw/secrets/mini.yaml
   # add key: op_service_account_token: <paste token>   (age-encrypted on save)
   git add … && git commit   # ciphertext only
   ```

5. Flip `onepasswordMcpEnabled = true;` in `modules/ai/ai-openclaw/service.nix`
   (comment above the flag explains the ordering hazard: flipping before step 4 breaks
   mini's activation — sops-nix fails on a declared-but-missing key).
6. Verify declarations, then deploy:

   ```sh
   secrets-check mini            # now 6/6 including op_service_account_token
   # on mini:
   darwin-rebuild switch --flake ~/git/homelab#mini
   ```

7. Verify: gateway log (`~/Library/Logs/openclaw/gateway.log`) shows the `1password`
   MCP server connecting; Control UI session → tool picker lists the allowlisted tools;
   `openclaw` asks nothing of the desktop app (SA auth is headless). Rotate = new token
   in sops + gateway restart.

## 4. Backing up a future secret into 1Password (e.g. the YubiKey SSH PIN)

Parallel threads (YubiKey re-enrollment) produce secrets whose RUNTIME delivery stays
local/sops (a CA-adjacent PIN is lifeline-class — migration plan §6 — and cicero is
headless, so desktop-app auth is unavailable there anyway). The 1Password copy is a
**recovery backup**, created from the workstation where the value is known:

1. Preferred (declaration-first): declare the secret in the consuming module's
   `secretspec.toml` with a chain that includes an `onepassword://homelab-<vault>`
   provider alias, then from the workstation:

   ```sh
   cd nix-config
   secretspec set <secret_name> --profile <profile> --reason "recovery backup (feature X)"
   ```

   This writes the convention Secure Note `secretspec/homelab/<profile>/<secret_name>`
   into the vault — later resolvable by name from any manifest that declares it.
2. Ad-hoc (no declaration yet), value via stdin so it never hits argv/shell history:

   ```sh
   printf '%s' "$VALUE" | op item create --vault homelab-nixos --category 'Secure Note' \
     --title 'secretspec/homelab/<profile>/<secret_name>' notesPlain=-
   ```

   Keep the title on the `secretspec/…` convention so a future `ref = { item =
   "secretspec/homelab/<profile>/<secret_name>", field = "notesPlain" }` declaration
   addresses it in place.
3. Never store secrets in item NOTES of vaults an agent can read via the mini SA server
   (`item_get` returns notes un-concealed even in metadata mode) — use concealed
   password fields, and keep agent-reachable vaults (`homelab-mini`) free of material
   the agent shouldn't see.

## 5. Audit expectations

- Fleet manifest: `require_reason = "agents"` — agent resolutions without `--reason` /
  `SECRETSPEC_REASON` are refused; the reason lands in the audit log.
- Audit log: JSONL, **value-free**, default `~/.local/state/secretspec/audit.log`
  (enabled by default; `[audit]` table in `~/.config/secretspec/config.toml` overrides
  path/cap — 1 MiB truncate-and-restart, no rotation). Records profile/scope/reason/
  provenance per access. Spot-check after agent sessions.
- 1Password side: the desktop app shows per-Environment MCP approvals (and remembers
  until lock); SA access is visible in the account's activity (web UI). The relay never
  exposes values, so MCP audit there is about WHO managed WHICH Environment.
- Repo policy unchanged: agents never run `sops`/`sudo`, never print values; `op` shell
  use by agents stays deny/ask-gated (permission rules in `home-configs/jacob-nixos.nix`).

## 6. Known caveats / risks

- **Relay parent-process verification:** the official relay validates its parent (the
  MCP client) binary — root-owned read-only store paths pass (opencode from
  `pkgs-unstable` does; user-writable installs like `~/.local/bin` are rejected —
  upstream community issue; workaround = launch through a root-owned wrapper script).
  If a client is ever rejected, the app log shows `Rejecting MCP connection …
  BinaryPermissions`.
- **Relay ↔ app coupling:** the wrapper tracks `pkgs._1password-gui` (26.05 stable =
  8.12.21 today), the same package `programs._1password-gui` installs — versions move
  together on host upgrades. The binary embeds `/opt/1Password/1password` path
  references (upstream install layout); verified working from the Nix store through
  `tools/list` on 2026-12-06 — if a future app update breaks IPC discovery, that string
  is the first suspect.
- **Environments is beta** and gated on the account feature flag (§3.1); tool names
  drifted upstream before (`list_secrets`→`list_variables`) — re-verify against
  `tools/list` after app upgrades.
- **Community package trust (mini):** `@takescake/1password-mcp` is NOT a 1Password
  product. Mitigations: exact version + sha256 + npmDepsHash pinned, SLSA provenance on
  the artifact, official `@1password/sdk` (WASM) underneath, least-privilege tool
  allowlist, vault allowlist env, SA scoped to one vault. Review its CHANGELOG before
  bumps; if 1Password ever ships an official SA-token server, switch to it.
- **`secrets-check mini` is intentionally red (5/6)** until §3.4 provisions the sops key
  — the single missing secret is `op_service_account_token`.

## 7. Phase 4 preview (out of scope here — documented per plan §7)

This change deliberately does NOT flip the fleet `host_op_*` providers. When Phase 4
runs, per `docs/secretspec-migration-plan.md`:

1. Prerequisites: vaults `homelab-augustus` / `homelab-nixos` / `homelab-mini` exist;
   per-SERVICE vaults+SAs created (~20, decided in plan §9 Q1); each host's SA token
   bootstrapped via sops (`secretspec_sa_token` in a tiny per-host yaml, 0400 to the
   service user; later `systemd-creds encrypt` + `LoadCredentialEncrypted=`).
2. Root manifest: `host_op_<host> = "null://"` →
   `onepassword+token://homelab-<host>` (tokens via provider credentials /
   `OP_SERVICE_ACCOUNT_TOKEN` — never in the URI); per-service chains flip to
   `op_<svc>` aliases as each service cuts over.
3. Per service: `secretspec import onepassword --profile <host> --scope <svc>` (copies
   MISSING values, never overwrites) → flip chain → redeploy → `secrets-check <host>
   --scope <svc>` → `git rm` the sops yaml.
4. Lifeline class (cicero/aedilis step-ca, ssh-cert-renewers, praeconinus) never moves;
   mini's `op_service_account_token` stays sops-delivered permanently (bootstrap).

The mini SA created in §3.4 doubles as the Phase-4 credential for
`host_op_mini`/`op_openclaw` resolution on mini — one token, two consumers (MCP server +
secretspec), same vault scope.
