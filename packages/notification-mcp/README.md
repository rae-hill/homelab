# notification-mcp

A standalone [Model Context Protocol](https://modelcontextprotocol.io) **stdio server** exposing
exactly one tool — `notify` — that pages the owner's phone through
[Pushover](https://pushover.net/api) with a severity-mapped priority. Built with Effect.

Purpose: agents announce an imminent permission ask card (or a blocking question) **before** it
appears, so the owner knows to look. The ask card remains the authoritative gate.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Layout

```
src/
├── main.ts     # Entry: layers once (fail-fast on bad env), then the stdio MCP server
├── server.ts   # makeRegistrations/makeServerOptions — importable/testable, no side effects
├── env.ts      # PUSHOVER_* config: value or _FILE form (fail-fast, typed EnvError)
├── errors.ts   # NotificationAuth/Transport/ApiError — nothing throws
├── pushover-policy.ts       # severity → priority/sound/retry/expire (pure, unit-tested)
├── services/notification.ts # NotificationService capability (send)
├── layers/pushover-notification.ts # NotificationServiceLive (Effect HttpClient)
└── tools/notify.ts failure.ts      # the ONE tool + declared tool-failure schema
```

## Severity mapping

| severity    | Pushover priority | sound        | extra                     |
| ----------- | ----------------- | ------------ | ------------------------- |
| `low`       | -1                | none         | quiet hours respected     |
| `normal`    | 0                 | `pushover`   | —                         |
| `high`      | 1                 | `siren`      | bypasses quiet hours      |
| `emergency` | 2                 | `persistent` | `retry=60`, `expire=3600` |

Emergency is priority 2 (acknowledgement-required): Pushover re-alerts every 60 s for up to an
hour until the owner acknowledges. Reserved for production-down class.

## Credentials

`PUSHOVER_USER_KEY_FILE` / `PUSHOVER_TOKEN_FILE` (preferred — a path, so the value never enters
the agent process env) or `PUSHOVER_USER_KEY` / `PUSHOVER_TOKEN` for manual runs.
`PUSHOVER_DEVICE` optionally targets one device; `PUSHOVER_API_URL` exists for tests only.

## Deployment

Bundled with rolldown and packaged by `nix-config/modules/ai/mcp-notification/package.nix`
(the `proton-mail-mcp` pattern), wired into the workstation agent stack via
`nix-config/modules/ai/ai-opencode/mcp.nix` (t3code inherits). Full architecture, owner
provisioning runbook, and rotation: `docs/notification-mcp.md`.
