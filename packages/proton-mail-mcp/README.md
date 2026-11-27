# proton-mail-mcp

A standalone [Model Context Protocol](https://modelcontextprotocol.io) **stdio server** for
Proton Mail, talking to the local Proton Mail Bridge over IMAP. Access is strictly
**env-whitelisted**: only sendboxes/folders/labels listed in the environment are exposed, and the
tool surface is read + label only (no sending, no deleting). Built with Effect.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Layout

```
src/
├── main.ts     # Entry point: builds service layers once (fail-fast on bad env), then launches
│               #   the stdio MCP server. Side-effectful startup lives only here.
├── server.ts   # makeServerOptions(mail, policy) — importable and testable, no side effects
├── env.ts      # EnvLive: typed env config (IMAP settings, whitelist)
├── services/
│   ├── mail.ts    # ImapMailService definition
│   └── policy.ts  # PolicyService definition + Live (env whitelist enforcement)
├── layers/
│   └── imap-mail.ts  # ImapMailServiceLive (imapflow + postal-mime)
└── tools/
    ├── read.ts label.ts   # MCP tool definitions
    └── failure.ts         # Single typed tool-failure shape (MailToolFailure schema)

rolldown.config.js  # Bundles to a single JS file for deployment
```

## Design

Same definition/implementation discipline as the homelab backend, in miniature: `services/`
declare the contracts, `layers/` implement them, and `main.ts` composes
(`ImapMailServiceLive` provided by `PolicyServiceLive` and `EnvLive`) before launching
`McpServer.layerStdio` over `NodeStdio`. `server.ts` stays pure so tests can exercise tool
behavior without spawning a process.

The `PolicyService` is the security boundary: every mail read/label operation is checked against
the env whitelist, and non-whitelisted resources fail closed. `tools/failure.ts` defines the
single declared tool-failure shape (`policy_denied`, `bridge_unavailable`, `message_not_found`,
…) that tools surface as MCP `isError` results, so the agent can tell "retry later" from "do not
retry".

## Deployment

Bundled with rolldown and packaged for the OpenClaw AI gateway host
(`nix-config/modules/ai/ai-openclaw/mail-mcp-package.nix`), where it is registered as an MCP
server for the agent.

## Scripts

```sh
yarn workspace proton-mail-mcp build      # rolldown bundle
yarn workspace proton-mail-mcp lint
yarn workspace proton-mail-mcp typecheck
yarn workspace proton-mail-mcp test
yarn workspace proton-mail-mcp circular
```
