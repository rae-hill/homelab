# planka-mcp

A standalone [Model Context Protocol](https://modelcontextprotocol.io) **stdio server** for
[Planka](https://github.com/plankanban/planka) ticket management, built with Effect. Wired into
opencode/T3 (workstation) and OpenClaw (mini).

> **Note:** This README was written by AI. Treat it as a living document and fix it when it drifts.

## Purpose

Agents can organize work into Planka cards, claim tickets, update checklists/comments, and track
progress. The server exposes a narrow board-scoped surface over Planka's REST API using a dedicated
boardUser/editor API key (`X-Api-Key`, Planka >= 2.0.0; homelab runs 2.1.0). It never exposes
delete/admin/config/webhook endpoints.

## Layout

```
src/
├── main.ts            # Entry: layers once (fail-fast on bad env), then stdio MCP server
├── server.ts          # makeRegistrations/makeServerOptions (read + write toolkits)
├── env.ts             # PLANKA_* config (API key value or _FILE; board allowlist; read-only)
├── errors.ts          # typed Auth/Transport/Api/Policy failures
├── shapes.ts          # compact response summarizers (board/card/task/comment/action)
├── services/planka.ts # PlankaService request capability
├── services/policy.ts # PolicyService (board allowlist, read-only, optional agent user id)
├── layers/planka-http.ts # FetchHttpClient interpreter (X-Api-Key, retries GET only)
└── tools/
    ├── read.ts        # list_projects, get_board, list_cards, get_card, list_comments,
    │                  # list_users, list_board_actions, list_card_actions, get_task_list
    ├── write.ts       # create/update/move card, add_comment, task lists/tasks, labels,
    │                  # assign/unassign, claim_card
    ├── shared.ts      # board policy checks + agent-user resolution
    └── failure.ts     # declared MCP tool-failure shape
```

## Configuration

| Env                    | Purpose                                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `PLANKA_BASE_URL`      | API base URL including `/api`; default `https://planka.plato-splunk.media/api`                                          |
| `PLANKA_API_KEY_FILE`  | preferred: path to the API key file (sops secret path; value never enters config/store/env)                             |
| `PLANKA_API_KEY`       | inline API key for manual runs/tests                                                                                    |
| `PLANKA_BOARD_IDS`     | optional comma-separated board id allowlist; empty = all boards visible to the Planka user                              |
| `PLANKA_AGENT_USER_ID` | optional override for `claim_card`; if unset, the server finds the user whose `apiKeyPrefix` matches the configured key |
| `PLANKA_READ_ONLY`     | `true`/`1` hides all write tools (read-only deployment)                                                                 |

## Tools

Reads: `list_projects`, `get_board`, `list_cards` (filter by list/label/assignee/search),
`get_card`, `list_comments`, `list_users`, `list_board_actions`, `list_card_actions`,
`get_task_list`.

Writes: `create_card`, `update_card`, `move_card`, `add_comment`, `create_task_list`, `add_task`,
`update_task`, `add_card_label`, `remove_card_label`, `assign_card`, `unassign_card`, `claim_card`.

Dates are ISO-8601 UTC; Planka `position` values are ordering numbers (`65536` appends).
`claim_card` assigns the configured agent, optionally moves to a list and adds a comment.

## Deployment

Packaged by `nix-config/modules/ai/mcp-planka/package.nix`, wired into opencode/T3 via
`nix-config/modules/ai/ai-opencode/mcp.nix` (sops-path gated) and OpenClaw via
`nix-config/modules/ai/ai-openclaw/service.nix` (`plankaMcpEnabled` gate). Full runbook
(Planka 2.1.0 upgrade, agent user/API-key provisioning, board setup, triggers): `docs/planka-mcp.md`.
