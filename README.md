# Homelab

Personal homelab monorepo: TypeScript services and frontends built on
[Effect](https://effect.website), plus the NixOS configuration that builds, deploys, and wires
everything together (Caddy, Kanidm, step-ca, Technitium DNS, observability, and more).

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Monorepo layout

```
.
├── packages/            # TypeScript workspaces (Yarn Berry, node-modules linker) — private app code
├── lib/                 # Publishable @rae-hill/* libraries (ESM; npm-published via semantic-release)
├── nix-config/          # NixOS flake-parts modules: hosts, services, packaging, secrets
│   ├── constants.nix        # Shared constants (ports, URLs)
│   ├── service-registry.nix # Service registry (subdomain, port, ACME, OIDC client per service)
│   ├── modules/             # Reusable modules by category (ai/, apps/, homelab/, identity/, …)
│   ├── home-configs/        # home-manager configs per user/host
│   └── system-configs/      # Per-host entry points (aedilis, augustus, cicero, mini, nixos, …)
├── docs/                # Plans, runbooks, and audits (see "Further docs" below)
├── repos/               # Read-only vendored upstream submodules for reference (effect, nixpkgs,
│                        #   step-ca, kanidm, …) — never edit, never import from
├── scripts/             # Dev/CI helpers (e2e runner, secret staging, cleanup, manual npm release)
├── certs/               # Local development certificates
├── flake.nix            # Flake: NixOS systems, devshell, packages, checks
└── secretspec.toml      # Declarative dev/e2e secret fixtures (SecretSpec)
```

## Packages

| Package                    | Role                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `shared`                   | Browser-safe schemas, constants, OIDC helpers, and utilities used by frontends **and** backends                                    |
| `homelab-services`         | Runtime-agnostic Effect service/config **definitions** (interfaces, tags, errors, schemas, middleware)                             |
| `homelab-services-node`    | Node.js service **implementations** (layers) and shell aggregates that wire them together                                          |
| `homelab-services-browser` | Browser service implementations (localStorage-backed stores)                                                                       |
| `homelab-api`              | `HttpApi` endpoint **definitions** — the contract shared by server and clients (also generates OpenAPI)                            |
| `homelab-server`           | HTTP server runtime: endpoint handlers, layer composition, OTel tracing, logging                                                   |
| `homelab-frontend`         | Astro + SolidJS dashboard (WiFi/DNS profile tools, OAuth flows) — deployed as static files via Caddy                               |
| `resume`                   | Rae Hill's resume site (Vite + React + TanStack Router + Chakra) with AI tailoring, cover-letter generation, and printing features |
| `homelab-data`             | Small pure-data utilities (depth-tagged line structures for compiling config payloads)                                             |
| `homelab-e2e-tests`        | End-to-end test suite run against a real bundled `homelab-server`                                                                  |
| `proton-mail-mcp`          | Standalone MCP stdio server for Proton Mail Bridge (env-whitelisted read + label tools)                                            |
| `notification-mcp`         | Effect-TS NotificationService + stdio MCP server (`notify`) that pages the owner's phone via Pushover, severity-mapped             |

Each package has its own README with details. Every `packages/*` workspace is private — nothing
there is ever published to npm.

### Publishable libraries (`lib/`)

`lib/` holds the ESM-only libraries published to npm as `@rae-hill/*` (currently `lib/scratch`,
the pipeline's proof-of-concept; see `lib/README.md`). On pushes to `main` touching `lib/**` (or
the release machinery), `.github/workflows/release.yml` runs the gates and then
multi-semantic-release: conventional commits decide each version bump, and
`yarn npm publish --access public --provenance --tolerate-republish --staged` publishes through
OIDC Trusted Publishing — no npm token exists anywhere. `--staged` means new versions wait for
approval on npmjs.com instead of going live immediately. First/manual publishes, dry runs, and
tarball inspection go through `scripts/manual-release.sh`. See the `creating-libs` skill and
`docs/npm-lib-publishing-plan.md`.

Private `packages/*` ride the same machinery without publishing: the workflow's second step
(`yarn release:packages`) runs semantic-release over the app workspaces for versions,
`<name>@<version>` tags, and changelogs only, and the Nix derivations read their `version`
straight from the workspace manifests — so releases keep derivation versions current
automatically. Versions stay on 0.x (breaking changes bump minor) until a deliberate 1.0
decision; `scripts/bootstrap-release-tags.sh` creates the one-time baseline tags every
semantic-release workspace needs (untagged first release = hardcoded 1.0.0).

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
  `Config`, `CoverLetter`, `Crypto`, `Printing`, `ProfilePayload`, `Tailor`) composed with
  `Layer.provide`/`Layer.provideMerge`. This is the only place inter-layer dependencies are wired.
- **`homelab-services-browser/src/layers/`** — browser-runtime layers parameterized over a storage
  port (e.g. `window.localStorage`), currently the tailor entry store and preset snapshot services.

### Backend composition (`homelab-server`)

`src/main.ts` is the composition root: it builds the `HttpApiBuilder.layer` over the
`homelab-api` definition (with handler layers from `src/handlers/<domain>/`), merges in Swagger
(`/openapi.json`), and provides every shell aggregate plus platform layers (Node file system, HTTP
client, HTTP server, env, logger, OTel tracing to Tempo). `Tailor` and `CoverLetter` are merged
and provided with one shared AI-infra layer set (`SharedAiInfra`: tailor quota + listing-cleanup
cache), so both features draw from a single quota budget and reuse cleanup results. Handlers are
thin: authenticate via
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

- **Node services** (`homelab-server`, `proton-mail-mcp`, `notification-mcp`) bundle to a single JS
  file with rolldown
  and are packaged as NixOS systemd services (`nix-config/modules/homelab/homelab-api/`).
  See `docs/nix-nodejs-services.md`. The homelab-api unit also ships the committed Typst assets
  for cover-letter PDF rendering (`TYPST_ASSETS_DIR` →
  `packages/homelab-services-node/assets/typst/`).
- **Frontends** (`homelab-frontend`, `resume`) build to static `dist/` directories served by Caddy.
  See `docs/nix-frontend-services.md`.
- **Secrets** are SOPS-encrypted per module (`secrets/<host>.yaml`) with dev/e2e fixtures managed
  by SecretSpec. See `docs/secretspec-migration-plan.md`.

### Hosts

| Host          | Role                                                                       |
| ------------- | -------------------------------------------------------------------------- |
| `augustus`    | Primary server: homelab-api, homelab-ui, Kanidm IDM, failure notifications |
| `nixos`       | Primary workstation                                                        |
| `praeconinus` | Public-facing server: restricted homelab-api/ui                            |
| `aedilis`     | Network services (Technitium DNS, …)                                       |
| `cicero`      | Certificate authority (step-ca) only                                       |
| `mini`        | Mac Mini (nix-darwin): Jellyfin                                            |

## Development

```sh
yarn install                 # Yarn Berry (node-modules linker); the yarn version comes from the
                             #   packageManager field via corepack — devshell and CI stay in sync
seed-secrets                 # devshell command: stage generated secret fixtures for watch-mode servers
yarn lint                    # eslint across all workspaces
yarn typecheck               # tsc across all workspaces
yarn test                    # vitest across all workspaces
e2e                          # devshell command: full e2e suite (boots its own server on :54328)
yarn workspace <name> dev    # per-package dev servers (e.g. homelab-server)
```

Formatting is handled automatically by the opencode harness (dprint + nixfmt); for bulk formatting
use the devshell `fmt` command. Two Nix gates backstop it: `nix build
.#checks.x86_64-linux.shellcheck` (shell scripts) and `nix build
.#checks.x86_64-linux.formatting` (repo-wide `dprint check`) — run the formatting gate before
committing, since agent commits use `git commit --no-verify` and skip the hook's repo-wide `fmt .`
(see `AGENTS.md`). Dependency patches live in `.yarn/patches/` (kobalte, solid-icons).

## Further docs

- `AGENTS.md` — conventions for AI agents working in this repo (path resolution, validation, commits)
- `docs/` — architecture plans, deployment runbooks, and audits (port assignments in
  `docs/port-assignments.md`; the cover-letter generator's plan of record in
  `docs/cover-letter-generator/`; the npm publishing design in `docs/npm-lib-publishing-plan.md`)
- `.opencode/skills/` — task-specific guides: `effect-services`, `frontend`, `adding-endpoints`,
  `adding-client-certs`, `creating-libs`, `nix-services`, `nix-hashes`, `port-assignments`,
  `validation`
- `repos/` — vendored upstream source for reference (read-only submodules; see the
  `effect-services` skill for the re-pinning workflow)
