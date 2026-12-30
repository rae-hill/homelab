# Planka MCP Server (`planka-mcp`)

First-party Effect-TS stdio MCP server (`packages/planka-mcp`) for Planka ticket management,
wired into **opencode + T3 Code** (workstation) and **OpenClaw** (mini), with an authenticated
Planka API key. Runbook for provisioning, board conventions, and trigger workflows below.

## 1. Architecture

| Layer       | Where                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| MCP server  | `packages/planka-mcp` (Effect-TS, stdio; read + write toolkits; policy board allowlist/read-only)       |
| Nix package | `nix-config/modules/ai/mcp-planka/package.nix` + `secretspec.toml` (x86_64-linux + aarch64-darwin)      |
| Workstation | `nix-config/modules/ai/ai-opencode/mcp.nix` — server `planka`, gated on `mcp-planka/secrets/nixos.yaml` |
| T3 Code     | inherits opencode (no T3 declaration; keep T3 provider env/shadowHome empty — `docs/mcp-servers.md` §3) |
| OpenClaw    | `nix-config/modules/ai/ai-openclaw/service.nix` — `plankaMcpEnabled` gate + `toolFilter.include`        |
| Permissions | `nix-config/modules/ai/ai-opencode/permissions.nix` — `planka_*` catch-all ask, read tools allowed      |
| Planka      | `nix-config/modules/apps/apps-planka/service.nix` — pinned to **2.1.0** (see §2)                        |

The server talks to Planka over the REST API with `X-Api-Key` (`PLANKA_API_KEY_FILE` preferred;
the value stays in the sops secret file and never enters opencode.json/the store). All board-scoped
tools check `PLANKA_BOARD_IDS` (if configured) and the Planka agent user itself is scoped by board
membership. No delete/admin/config/webhook endpoints are exposed.

## 2. Planka version pin — 2.1.0 (do not bump past 2.1.x)

- `2.0.0-rc.4` (previous pin) has **no API-key auth** (`X-Api-Key` absent) and `OIDC_ENFORCED=true`
  blocks all password login (`access-tokens/create` returns `USE_SINGLE_SIGN_ON`). There is no clean
  headless machine-auth path on rc.4.
- `2.1.0` is the **last Community release with both OIDC/SSO and API keys** (`X-Api-Key`,
  `POST /api/users/{id}/api-key`, DB webhooks).
- `2.2.0+` removed OIDC/SSO from Community (Pro feature) and deactivates SSO users on upgrade; do not
  bump until identity is migrated intentionally.

API keys authenticate independently of OIDC enforcement once minted. **Kanidm service accounts are
not usable for Planka auth:** Planka's OIDC integration is authorization-code/browser flow only
(`exchange-with-oidc` callback) and has no `client_credentials` path. Use a Planka-local `boardUser`
with board `editor` membership + Planka API key.

## 3. Provisioning runbook (owner, one-time)

Prerequisites: the Planka 2.1.0 deploy has activated (PR merge) and a restic/DB backup was taken.

> **One-time `OIDC_ENFORCED=false` window:** Planka 2.1.0's `POST /api/users` still throws
> `NOT_ENOUGH_RIGHTS` when OIDC is enforced (true for admins too), and password login is blocked.
> Create the local agent user with a temporary `OIDC_ENFORCED=false` deployment (or equivalent
> maintenance override), then re-enable OIDC immediately. Keep the window short; the vhost is already
> behind Caddy/tailnet/public as configured.

1. **Verify upgrade:** `curl -s https://planka.plato-splunk.media/api/bootstrap | jq .version` →
   `2.1.0`; verify owner OIDC login still works; take a backup.
2. **Temporarily set `OIDC_ENFORCED = "false"`** in
   `nix-config/modules/apps/apps-planka/service.nix` (temporary maintenance change; deploy; remember to
   revert immediately after step 4).
3. **Log in as local admin** (`DEFAULT_ADMIN_USERNAME=admin`, password from sops
   `planka_default_admin_pass`) via `POST /api/access-tokens`:
   ```sh
   ADMIN_JWT=$(curl -sS -X POST https://planka.plato-splunk.media/api/access-tokens \
     -H 'content-type: application/json' \
     -d '{"emailOrUsername":"admin","password":"<planka_default_admin_pass>"}' | jq -r .item)
   ```
4. **Create the agent user** (role `boardUser`; do not grant admin/projectOwner), then mint its API
   key (returned once):
   ```sh
   AGENT_ID=$(curl -sS -X POST https://planka.plato-splunk.media/api/users \
     -H "authorization: Bearer ${ADMIN_JWT}" -H 'content-type: application/json' \
     -d '{"email":"planka-agent@a.plato-splunk.media","password":"<random-strong-unused>","role":"boardUser","name":"Planka Agent","username":"planka_agent"}' \
     | jq -r .item.id)
   curl -sS -X POST "https://planka.plato-splunk.media/api/users/${AGENT_ID}/api-key" \
     -H "authorization: Bearer ${ADMIN_JWT}" | jq -r .included.apiKey
   ```
   Optionally create separate users/keys for OpenClaw vs workstation (better audit/rotation) — the
   wiring supports one key per stack (`mcp-planka/secrets/nixos.yaml` vs
   `ai-openclaw/secrets/mini.yaml`).

5. **Revert/redeploy `OIDC_ENFORCED = "true"`** and confirm OIDC login works and the API key
   authenticates:
   ```sh
   curl -sS https://planka.plato-splunk.media/api/projects -H "X-Api-Key: <key>" | jq .
   ```
6. **Assign board membership:** add the agent user as `editor` (or `viewer` for read-only) on the
   target board(s) only. Locate board id via `GET /api/boards/<id>` or the project UI. Boards are
   identified by numeric ids; optionally set `PLANKA_BOARD_IDS` in the wiring to hard-fence them.
7. **Store the key in sops** (owner; `.sops.yaml`-encrypted):
   - workstation: `nix-config/modules/ai/mcp-planka/secrets/nixos.yaml` key
     `planka_agent_api_key` — the `pathExists` gate in `ai-opencode/mcp.nix` then exposes the
     `planka` server to opencode/T3 automatically.
   - mini/OpenClaw: add `planka_agent_api_key` to
     `nix-config/modules/ai/ai-openclaw/secrets/mini.yaml`, then flip `plankaMcpEnabled = true` in
     `ai-openclaw/service.nix` and deploy mini.
8. **Verify tool surface:** in opencode/T3 list `planka_*` tools (read tools allowed; writes ask);
   in OpenClaw verify the `planka` MCP server starts and `toolFilter` tools appear.

**Rotation:** `POST /api/users/{id}/api-key` regenerates and invalidates the old key; update the sops
key and restart/reload the MCP clients (server reads `PLANKA_API_KEY_FILE` at startup). Sharing one
key across stacks is simpler; per-stack keys allow independent rotation/audit.

## 4. Triggers and agent workflow

MCP is request/response (pull) — a stdio server cannot push unsolicited events to agents. Two layers:

### Phase 1 — recommended MVP: polling/claim convention

Establish board conventions, e.g. lists `Ready` → `In Progress` → `Review` → `Done`, labels
`agent:openclaw` / `agent:t3`. An OpenClaw cron/webhook or T3 scheduled task every N minutes asks
the agent to call `list_cards` (filter `listId`/`labelId`/`assigneeUserId`/search), then:

1. `get_board` / `get_card` to inspect the ticket;
2. `claim_card` (assigns the agent user via API key prefix or `PLANKA_AGENT_USER_ID`, optionally
   moves to `In Progress`, adds a progress comment);
3. work, updating checklist tasks/comments via `update_task` / `add_comment`;
4. `move_card` to `Review`/`Done` and comment with results.

One worker per lane (or claim/assignee check) avoids two agents grabbing the same card.

### Phase 2 — push triggers (when real-time is needed)

- **Planka webhooks (2.1.0):** admin UI/API `/api/webhooks` (admin-only), events include card/comment/
  task/list/board events; sends POST JSON with optional bearer `accessToken`; **no retries, no
  delivery IDs, no HMAC**. Fire-and-forget.
- **OpenClaw:** `hooks.*` supports `POST /hooks/wake|agent|<mapping>` with bearer token + isolated
  sessions/transform filters. Current `openclaw.plato-splunk.media` vhost is **mTLS-gated**, so a
  dedicated token-only tailnet hook route (or Planka client cert) is needed; adding a new base
  section also needs seed/include migration.
- **T3 Code:** scheduled-task `On webhook` (`/api/hooks/<taskId>/<token>`) / Workflows webhooks
  (`/api/hooks/wf-...`). Public URLs depend on T3 Connect; local route needs a tailnet reverse proxy
  into 127.0.0.1:3773 (mTLS vhost). T3 neutralizes untrusted placeholder content, max 1 MiB.
- **Recommended push design:** a small authenticated **bridge/receiver** on augustus receives Planka
  webhooks, filters board/list/label/event, drops events authored by the agent user (self-loop
  prevention), dedupes/queues (compensating for Planka's lack of retries), and forwards to
  OpenClaw/T3 hook endpoints. Treat webhook payloads as untrusted; keep agent toolFilter narrow.

## 5. Validation / operation

- Server tests: `yarn workspace planka-mcp test` (env, HTTP layer header/error mapping, tool
  surface/policy/claim flows).
- Package build: `nix build .#packages.x86_64-linux.planka-mcp` (and aarch64-darwin for mini).
- Wiring eval: `nix eval .#homeConfigurations.jacob@nixos.config.home.activationPackage.drvPath` and
  `nix eval .#darwinConfigurations.mini.system.drvPath`.
- OpenClaw tool allowlist must match `packages/planka-mcp/src/tools/*`; re-enumerate after tool
  changes. No admin/delete tools exist by design.
