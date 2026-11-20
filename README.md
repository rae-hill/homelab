# Homelab

Personal homelab monorepo: TypeScript services and frontends built on
[Effect](https://effect.website), plus the NixOS configuration that builds, deploys, and wires
everything together (Caddy, Kanidm, step-ca, Technitium DNS, observability, and more).

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Monorepo layout

```
.
├── packages/            # TypeScript workspaces (Yarn Berry, PnP) — the application code
├── nix-config/          # NixOS flake-parts modules: hosts, services, packaging, secrets
│   ├── constants.nix        # Shared constants (ports, URLs)
│   ├── service-registry.nix # Service registry (subdomain, port, ACME, OIDC client per service)
│   ├── modules/             # Reusable modules by category (ai/, apps/, homelab/, identity/, …)
│   ├── home-configs/        # home-manager configs per user/host
│   └── system-configs/      # Per-host entry points (aedilis, augustus, cicero, mini, nixos, …)
├── docs/                # Plans, runbooks, and audits (see "Further docs" below)
├── repos/               # Read-only vendored upstream submodules for reference (effect, nixpkgs,
│                        #   step-ca, kanidm, …) — never edit, never import from
├── scripts/             # Dev/CI helpers (e2e runner, secret staging, cleanup)
├── certs/               # Local development certificates
├── patches/             # Dependency patch files (changesets); Yarn's own patches live in
│                        #   .yarn/patches/ (kobalte, solid-icons)
├── flake.nix            # Flake: NixOS systems, devshell, packages, checks
└── secretspec.toml      # Declarative dev/e2e secret fixtures (SecretSpec)
```

## Packages

| Package                  | Role                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `shared`                 | Browser-safe schemas, constants, OIDC helpers, and utilities used by frontends **and** backends                 |
| `homelab-services`       | Runtime-agnostic Effect service/config **definitions** (interfaces, tags, errors, schemas, middleware)         |
| `homelab-services-node`  | Node.js service **implementations** (layers) and shell aggregates that wire them together                      |
| `homelab-services-browser` | Browser service implementations (localStorage-backed stores)                                                  |
| `homelab-api`            | `HttpApi` endpoint **definitions** — the contract shared by server and clients (also generates OpenAPI)         |
| `homelab-server`         | HTTP server runtime: endpoint handlers, layer composition, OTel tracing, logging                                |
| `homelab-frontend`       | Astro + SolidJS dashboard (WiFi/DNS profile tools, OAuth flows) — deployed as static files via Caddy           |
| `resume`                 | Rae Hill's resume site (Vite + React + TanStack Router + Chakra) with AI tailoring/printing features            |
| `homelab-data`           | Small pure-data utilities (depth-tagged line structures for compiling config payloads)                          |
| `homelab-e2e-tests`      | End-to-end test suite run against a real bundled `homelab-server`                                               |
| `proton-mail-mcp`        | Standalone MCP stdio server for Proton Mail Bridge (env-whitelisted read + label tools)                         |

Each package has its own README with details.

## How Effect services are organized

The backend is built around a strict split between **definitions** and **implementations**, which
keeps service interfaces browser-safe and testable, and lets one definition have multiple runtime
implementations.

```
                shared  (schemas, constants, OIDC — browser-safe)
                   │
           homelab-services  (service/config DEFINITIONS: Def interfaces,
                   │          Context tags, typed errors, middleware)
        ┌──────────┴───────────┐
homelab-services-node    homelab-services-browser
 (IMPLEMENTATIONS:        (IMPLEMENTATIONS for the
  Live layers + shell      browser: localStorage-backed
  aggregates)              stores)
        │                        │
  homelab-server           frontends (resume, …)
  (composition root)
```

`homelab-api` sits alongside this stack as the **HTTP contract**: it imports schemas and middleware
from `homelab-services` and defines endpoints, then both the server (to implement them) and the
frontends (to call them) depend on it.

### Definitions (`homelab-services`)

Every service file declares:

1. A path-based URI constant (`"homelab-api/services/<domain>/<ServiceName>"`)
2. Tagged errors (`Data.TaggedError`)
3. A `Def` interface describing the service's methods
4. A `Context.Service` tag class
5. Accessor functions built with `Effect.fn("Service.method")` so every call gets an OTel span

Configs (`config/`), schemas (`schemas/`), errors (`errors/`), and HTTP middleware
(`middleware/auth-middleware.ts`, `basic-auth-middleware.ts`) follow the same pattern. Nothing in
this package touches Node or browser APIs — it is safe to import anywhere.

### Implementations (`homelab-services-node`, `homelab-services-browser`)

- **`homelab-services-node/src/layers/`** — one file per service exporting a `XxxServiceLive`
  layer built over a private (never exported) `Impl` class. Dependencies are `yield*`'d in the
  layer effect and constructor-injected.
- **`homelab-services-node/src/shell/`** — domain aggregates (`Authentication`, `Authorization`,
  `Crypto`, `Printing`, `ProfilePayload`, `Tailor`, `Config`) composed with
  `Layer.provide`/`Layer.provideMerge`. This is the only place inter-layer dependencies are wired.
- **`homelab-services-browser/src/layers/`** — browser-runtime layers parameterized over a storage
  port (e.g. `window.localStorage`), currently the tailor entry store and preset snapshot services.

### Backend composition (`homelab-server`)

`src/main.ts` is the composition root: it builds the `HttpApiBuilder.layer` over the
`homelab-api` definition (with handler layers from `src/handlers/<domain>/`), merges in Swagger
(`/openapi.json`), and provides every shell aggregate plus platform layers (Node file system, HTTP
client, HTTP server, env, logger, OTel tracing to Tempo). Handlers are thin: authenticate via
middleware, authorize via `AuthorizationService.canView(identity, "<Endpoint_URI>", args)`
(fine-grained, per-endpoint), then delegate to services.

### Frontend composition

Frontends consume the **same** `homelab-api` definition through Effect's typed HTTP client:

```ts
const client = yield* HttpApiClient.make(Homelab.HomelabApi, { baseUrl: apiBaseUrl })
const result = yield* client.make(Homelab.StatusEndpoints.Health.HealthEndpoint, ...)
```

so requests/responses/errors are type-checked against the server contract at compile time.

- **`homelab-frontend`** runs these effects through `src/lib/runtime.ts`, a small Effect runtime
  providing `FetchHttpClient`, session storage, and an Astro-backed `ConfigProvider`. State lives
  in nanostores; components never call effects directly (container/view split).
- **`resume`** additionally uses `homelab-services-browser`: `src/state/services.ts` builds a
  cached localStorage layer and exposes `runBrowser(program)` to run service effects at the React
  boundary.

### Anatomy of an endpoint (end to end)

1. Schemas + errors in `homelab-services` (or `shared`)
2. Endpoint definition in `homelab-api` (path, methods, success/error schemas, middleware,
   authorization URI)
3. Handler in `homelab-server/src/handlers/<domain>/` + unit test
4. E2E test in `homelab-e2e-tests/src/<domain>/`
5. Typed client calls in the frontends via `HttpApiClient`

See `docs/adding-new-homelab-endpoint.md` for the full walkthrough, and `.opencode/skills/`
(`effect-services`, `frontend`, `adding-endpoints`) for detailed conventions.

## Deployment (NixOS)

Everything is deployed from `flake.nix`:

- **Node services** (`homelab-server`, `proton-mail-mcp`) bundle to a single JS file with rolldown
  and are packaged as NixOS systemd services (`nix-config/modules/homelab/homelab-api/`).
  See `docs/nix-nodejs-services.md`.
- **Frontends** (`homelab-frontend`, `resume`) build to static `dist/` directories served by Caddy.
  See `docs/nix-frontend-services.md`.
- **Secrets** are SOPS-encrypted per module (`secrets/<host>.yaml`) with dev/e2e fixtures managed
  by SecretSpec. See `docs/secretspec-migration-plan.md`.

### Hosts

| Host          | Role                                                                          |
| ------------- | ------------------------------------------------------------------------------ |
| `augustus`    | Primary server: homelab-api, homelab-ui, Kanidm IDM, failure notifications      |
| `nixos`       | Primary workstation                                                             |
| `praeconinus` | Public-facing server: restricted homelab-api/ui                                 |
| `aedilis`     | Network services (Technitium DNS, …)                                            |
| `cicero`      | Certificate authority (step-ca) only                                            |
| `mini`        | Mac Mini (nix-darwin): Jellyfin                                                 |

## Development

```sh
yarn install                 # Yarn Berry PnP (zero-installs; .yarn/cache committed)
yarn lint                    # eslint across all workspaces
yarn typecheck               # tsc across all workspaces
yarn test                    # vitest across all workspaces
e2e                          # devshell command: full e2e suite (boots its own server on :54328)
yarn workspace <name> dev    # per-package dev servers (e.g. homelab-server)
```

Formatting is handled automatically by the opencode harness (dprint + nixfmt); for bulk formatting
use the devshell `fmt` command. `nix build .#checks.x86_64-linux.shellcheck` gates shell scripts.
Commits from agents must use `git commit --no-verify` (see `AGENTS.md`).

## Further docs

- `AGENTS.md` — conventions for AI agents working in this repo (path resolution, validation, commits)
- `docs/` — architecture plans, deployment runbooks, and audits (port assignments in
  `docs/port-assignments.md`)
- `.opencode/skills/` — task-specific guides: `effect-services`, `frontend`, `adding-endpoints`,
  `adding-client-certs`, `nix-services`, `nix-hashes`, `port-assignments`, `validation`
- `repos/` — vendored upstream source for reference (read-only submodules; see the
  `effect-services` skill for the re-pinning workflow)
