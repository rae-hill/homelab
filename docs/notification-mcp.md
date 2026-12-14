# notification-mcp — agent → owner phone (Pushover)

> **For agents:** the doctrine is in `AGENTS.md` → "Contacting the owner (Pushover)". This
> document is the architecture/maintenance reference for humans.

The notification MCP lets an agent reach the owner's phone through
[Pushover](https://pushover.net/api) **before** a permission ask card appears (or when it is
blocked and needs a decision). It is a first-party Effect-TS library + stdio MCP server, packaged
exactly like the Proton Mail MCP (`packages/proton-mail-mcp` +
`nix-config/modules/ai/ai-openclaw/mail-mcp-package.nix`) — the owner's words: "in-house library
just like the protonmail mcp server".

## 1. Shape

```
packages/notification-mcp/            # private workspace package (never published)
├── src/
│   ├── main.ts                       # stdio entry: env → layers → McpServer.layerStdio
│   ├── server.ts                     # makeRegistrations/makeServerOptions (importable/testable)
│   ├── env.ts                        # PUSHOVER_* config (value OR _FILE form, fail-fast)
│   ├── errors.ts                     # NotificationAuth/Transport/ApiError — nothing throws
│   ├── pushover-policy.ts            # severity → priority/sound/retry/expire (PURE)
│   ├── services/notification.ts      # NotificationService capability (send: NotifyInput → receipt)
│   ├── layers/pushover-notification.ts  # Pushover interpreter (Effect HttpClient)
│   └── tools/{notify,failure}.ts     # the ONE `notify` tool + declared tool-failure schema
├── test/                             # 23 unit tests (mapping, errors, MCP surface, env)
└── rolldown.config.js                # single-file bundle → dist/bundle/main.js
```

The capability/implementation split mirrors the homelab-services pattern in miniature:
`services/notification.ts` declares `NotificationService`; `layers/pushover-notification.ts`
provides the Pushover interpreter; `main.ts` composes and launches. `server.ts` stays pure so
tests exercise the real tool wiring against stubs (`effect/ai/McpTest`).

Nix: `nix-config/modules/ai/mcp-notification/package.nix` →
`flake.packages.{x86_64-linux,aarch64-darwin}.notification-mcp` (nix-filter →
`fetchYarnBerryDeps` shared lockfile hash → rolldown → nodejs wrapper).

## 2. The `notify` tool

| Param      | Type                                       | Notes                                                          |
| ---------- | ------------------------------------------ | -------------------------------------------------------------- |
| `severity` | `low` \| `normal` \| `high` \| `emergency` | required — see the table below                                 |
| `title`    | string                                     | required — Pushover title, ~60 chars displays comfortably      |
| `message`  | string                                     | required — what is about to happen / what decision is needed   |
| `tags`     | string[] (optional)                        | appended as normalized `#hashtag` tokens for search/automation |

Success returns `{ severity, requestId, status }` (`requestId` = Pushover's `request`, quote it
when reporting delivery problems). Failures surface as MCP `isError` results with a declared
`NotifyToolFailure` shape: `auth_error` (credential wrong — do not retry), `transport_error`
(Pushover unreachable — retry later), `api_error` (Pushover rejected the payload; its own reason
is in `message`).

## 3. Severity → Pushover mapping

| Severity    | Priority | Meaning                                                | Sound        | Extra                     |
| ----------- | -------- | ------------------------------------------------------ | ------------ | ------------------------- |
| `low`       | -1       | Informational; quiet hours respected, no sound         | none         | —                         |
| `normal`    | 0        | A decision is needed (default; the ask-card companion) | `pushover`   | —                         |
| `high`      | 1        | Time-sensitive; bypasses quiet hours                   | `siren`      | —                         |
| `emergency` | 2        | Production-down class; **requires acknowledgement**    | `persistent` | `retry=60`, `expire=3600` |

Emergency sends `retry`/`expire` because Pushover rejects priority 2 without them: it re-alerts
every 60 s for up to an hour until the owner acknowledges — the "server crashed at 03:00" tier.
Mapping lives in one pure module (`src/pushover-policy.ts`), unit-tested per severity.

## 4. Credentials (owner runbook)

The Pushover pair (user key + application token) is **account-wide** and is the SAME pair the
systemd `failure-notifs` handler already uses
(`nix-config/modules/homelab/homelab-failure-notifs/`). The MCP server reads them from
`PUSHOVER_USER_KEY_FILE` / `PUSHOVER_TOKEN_FILE` **pointers** (the failure-notifs `_FILE`
contract), so no value enters `opencode.json`, the Nix store, or the server's inherited env.

Two secret names are declared (deliberately distinct from `pushover_user_key` /
`pushover_token`):

| Secret name                | Content                            | Owner call                                                             |
| -------------------------- | ---------------------------------- | ---------------------------------------------------------------------- |
| `notify_pushover_user_key` | the Pushover **user key**          | same value as failure-notifs (account-wide — no reason to differ)      |
| `notify_pushover_token`    | the Pushover **application token** | reuse the existing token, **or** mint a dedicated "homelab agents" app |

A dedicated token is the nicer option: agent pages then carry their own application name/icon in
the Pushover notification list, distinguishable from systemd failure pages at a glance.

### Exact owner steps (cannot be done by agents — `sops` is denied)

```sh
cd ~/git/homelab/nix-config

# 1. create + encrypt the secrets file (same age recipients as every secrets/<host>.yaml;
#    the creation rule in .sops.yaml matches secrets/<dir>/<file>.yaml automatically)
mkdir -p modules/ai/mcp-notification/secrets
cp system-configs/augustus/secrets/failure-notifs.yaml /tmp/opencode/nm.yaml   # OPTIONAL shortcut:
#    decrypt it first, then re-encrypt only the two keys you want under the new names.
sops modules/ai/mcp-notification/secrets/nixos.yaml
#    ... in the editor, set EXACTLY these two plain keys:
#      notify_pushover_user_key: <the Pushover user key>
#      notify_pushover_token:    <reuse failure-notifs' token, or a new app token>

# 2. verify the file decrypts for the workstation
SOPS_AGE_KEY_FILE=~/.config/sops/age/keys.txt sops -d \
  modules/ai/mcp-notification/secrets/nixos.yaml | grep -c notify_pushover

# 3. commit + deploy (Controller/owner only)
git add modules/ai/mcp-notification/secrets/nixos.yaml
git commit --no-verify -m "feat(secrets): provision notification-mcp pushover credentials"
# ... via PR, then: deploy nixos   (home-manager switch lands the sops secrets)
```

Notes:

- The sops declaration is **pathExists-gated** (`modules/ai/ai-opencode/mcp.nix`): until the
  file exists in the git tree, home activation stays green and the `notification` server is
  simply absent from `opencode.json`. Creating the file is the enable flag — no Nix edit needed.
- Both keys must land in ONE commit: sops-nix hard-fails activation on a declared-but-missing key.
- To verify after deploy: `jq '.mcp.servers.notification' ~/.config/opencode/opencode.json` and
  `ls -l ~/.config/sops-nix/secrets/notify_pushover_*`.

### Rotation

Edit the values in place (`sops modules/ai/mcp-notification/secrets/nixos.yaml`), commit, deploy
`nixos`. The server re-reads the credential FILES at every send, so a value change needs no
restart once the file on disk is updated; a _renamed_ file/sopsSecret needs the Nix path updated
too. Revoking a token in the Pushover dashboard makes every holder fail with `auth_error`
(the systemd failure-notifs pages would fail the same way — rotate both together).

## 5. Wiring

| Stack    | Where                                                         | State                                                         |
| -------- | ------------------------------------------------------------- | ------------------------------------------------------------- |
| opencode | `modules/ai/ai-opencode/mcp.nix` (`mcp.servers.notification`) | wired, pathExists-gated on the sops file                      |
| t3code   | inherits opencode                                             | free (see `docs/mcp-servers.md` §3)                           |
| openclaw | `modules/ai/ai-openclaw/service.nix`                          | **not wired** — package builds for aarch64-darwin when wanted |

Permission rule: `notification_notify` is **allowed** in `modules/ai/ai-opencode/permissions.nix`.
Gating the page behind a card would produce exactly the silence the capability exists to prevent;
the tool's blast radius is one notification (severity controls noise). The permission-gate plugin
(`permission-gate-plugin.js`) does not touch `notification_*` actions — MCP tool actions are not
shell/edit/webfetch/rm, so they pass through at the rule-evaluated effect.

## 6. Relationship to systemd `failure-notifs`

They share the Pushover account, not the code path:

|                  | `homelab-failure-notifs`                               | `notification-mcp`                            |
| ---------------- | ------------------------------------------------------ | --------------------------------------------- |
| Trigger          | systemd `OnFailure=` template unit                     | an agent calling `notify`                     |
| Delivery         | `curl` POST, SecretSpec exec wrapper resolves `_FILE`s | Effect HttpClient POST, sops `_FILE` pointers |
| Default priority | 1 (high, configurable)                                 | per-severity (see §3)                         |
| Audience         | "a service died"                                       | "an agent is about to ask you something"      |

Keeping them separate is deliberate: the failure handler must keep working when the Node/agent
stack is broken, and the agent page must not be conflated with pager-grade infra alerts (that is
what `emergency` is for, used sparingly).

## 7. Validation

```sh
yarn workspace notification-mcp test          # 23 unit tests, no network
yarn workspace notification-mcp typecheck
nix build .#notification-mcp                  # bundle + wrapper
# stdio handshake without credentials: expect a fail-fast env error, not a hang
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  | timeout 15 nix run .#notification-mcp
```
