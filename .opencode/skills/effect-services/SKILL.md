---
name: effect-services
description: Effect-TS service and code patterns plus the vendored reference repos under ./repos/ (effect, kobalte, astro, nanostores, nixpkgs, home-manager, kanidm, crypto, step-ca, step-cli, technitium, nix-darwin). Use when writing Effect services/layers/code, looking up upstream source for reference, adding a new vendored submodule, or updating vendored submodules.
---

# Effect Services & Code Patterns

## Vendored Repositories

Upstream repos are vendored at `./repos/` as read-only reference material via **shallow git
submodules** pinned to exact upstream commits — the `flake.lock` rev for the distro repos, the tag
nixpkgs builds for app repos. Submodule contents are excluded from Nix's flake-source ingestion,
so `repos/` never bloats builds or deploy copies. The **eight heavyweight trees are the
exception**: the two nixpkgs trees plus `openclaw`, `opencode`, `t3code`, `astro`, `effect`, and
`kanidm` are shared **reference clones** (machine-wide cache, pinned in
`repos/reference-repos.json`, symlinked into `repos/<name>` by `scripts/reference-repos.sh` —
`docs/reference-repos.md`) so fresh worktrees don't re-clone gigabytes each. After a fresh clone,
run `git submodule update --init` (submodules) plus `reference-repos` (reference clones) to
populate `repos/`.

| Directory                     | Source                                              | Purpose                                                                                                                                                                      |
| ----------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repos/effect/`               | https://github.com/Effect-TS/effect.git             | **reference clone** — Effect runtime & platform                                                                                                                              |
| `repos/kobalte/`              | https://github.com/kobaltedev/kobalte.git           | SolidJS UI component library                                                                                                                                                 |
| `repos/astro/`                | https://github.com/withastro/astro.git              | **reference clone** — Astro framework                                                                                                                                        |
| `repos/nanostores/`           | https://github.com/nanostores/nanostores.git        | Nanostores state management                                                                                                                                                  |
| `repos/nixpkgs-26.11/`        | https://github.com/NixOS/nixpkgs.git                | NixOS packages & modules (stable 26.11; **reference clone** pinned in `repos/reference-repos.json`, kept in sync with the `nixpkgs` rev in `flake.lock`)                     |
| `repos/nixpkgs-unstable/`     | https://github.com/NixOS/nixpkgs.git                | NixOS packages & modules (unstable; **reference clone** pinned in `repos/reference-repos.json`, kept in sync with the `nixpkgs-unstable` rev in `flake.lock`)                |
| `repos/kanidm/`               | https://github.com/kanidm/kanidm.git                | **reference clone** — Kanidm IDM server + CLI source                                                                                                                         |
| `repos/kanidm-provision/`     | https://github.com/oddlama/kanidm-provision.git     | Declarative Kanidm provisioning tool                                                                                                                                         |
| `repos/crypto/`               | https://github.com/smallstep/crypto.git             | go.step.sm/crypto library (tag `v0.91.0` = step-cli's go.mod pin; step-ca v0.30.2 pins `v0.77.1`)                                                                            |
| `repos/step-ca/`              | https://github.com/smallstep/certificates.git       | step-ca server source (tag `v0.30.2`, matches nixpkgs-26.11)                                                                                                                 |
| `repos/step-cli/`             | https://github.com/smallstep/cli.git                | step CLI source (tag `v0.31.0`, matches nixpkgs-26.11)                                                                                                                       |
| `repos/technitium-dnsserver/` | https://github.com/TechnitiumSoftware/DnsServer.git | Technitium DNS Server source                                                                                                                                                 |
| `repos/openclaw/`             | https://github.com/openclaw/openclaw.git            | **reference clone** — OpenClaw AI agent gateway source (tag `v2026.10.5` = nixpkgs-unstable pin)                                                                             |
| `repos/opencode/`             | https://github.com/anomalyco/opencode.git           | **reference clone** — OpenCode CLI + server source (tag `v2.6.7` = pkgs-unstable pin)                                                                                        |
| `repos/nix-darwin/`           | https://github.com/nix-darwin/nix-darwin.git        | nix-darwin modules (macOS; pinned to the `nix-darwin` rev in `flake.lock`)                                                                                                   |
| `repos/home-manager/`         | https://github.com/nix-community/home-manager.git   | home-manager modules (pinned to the `home-manager` rev in `flake.lock`)                                                                                                      |
| `repos/sops-nix/`             | https://github.com/Mic92/sops-nix.git               | sops-nix modules — NixOS/HM/darwin sops integration (pinned to the `sops-nix` rev in `flake.lock`)                                                                           |
| `repos/secretspec/`           | https://github.com/cachix/secretspec.git            | SecretSpec CLI + providers — declarative secrets (tag `v0.22.0` = nixpkgs-unstable pin; see `docs/secretspec-migration-plan.md`)                                             |
| `repos/puppeteer/`            | https://github.com/puppeteer/puppeteer.git          | puppeteer-core source (tag `puppeteer-core-v25.16.0`, matches the npm pin)                                                                                                   |
| `repos/open-resume/`          | https://github.com/xitanggg/open-resume.git         | OpenResume PDF resume-parser reference (`src/app/lib/parse-resume-from-pdf/`; pinned at `main`)                                                                              |
| `repos/oidc-client-ts/`       | https://github.com/authts/oidc-client-ts.git        | oidc-client-ts source — OIDC PKCE/refresh flows in `packages/shared` (tag `v3.5.0`, matches the npm pin)                                                                     |
| `repos/proton-mcp/`           | https://github.com/jorgenclaw/proton-mcp.git        | Proton MCP server — audited SUSPICIOUS, vendored as a reference foil only (see `docs/openclaw-mini-plan.md`)                                                                 |
| `repos/monitorOS/`            | https://github.com/eriskhan/monitorOS.git           | monitorOS source — turns an iMac18,3 into a 5K ThunderboltIP external display (tag `v0.1.1`; fork-candidate reference for iMac15,1)                                          |
| `repos/typst.ts/`             | https://github.com/Myriad-Dreamin/typst.ts.git      | typst.ts compiler/renderer — `NodeCompiler` napi binding reference (tag `v0.7.0` = the `@myriaddreamin/typst-ts-node-compiler` npm pin)                                      |
| `repos/rustical/`             | https://github.com/lennart-k/rustical.git           | rustical CalDAV/CardDAV server source — OIDC login, app tokens, figment config (tag `v0.20.3` = nixpkgs-unstable pin)                                                        |
| `repos/t3code/`               | https://github.com/pingdotgg/t3code.git             | **reference clone** — T3 Code agent control-plane source — t3 server CLI, provider adapters (incl. OpenCode), pairing, managed policy (tag `v0.1.17` = nixpkgs-unstable pin) |

- Prefer examples and patterns from the vendored source over generated guesses or web search results
- Do NOT edit files under `./repos/`
- Do NOT import from `./repos/` — application code imports from normal package dependencies (e.g. `effect`, `@effect/platform`, `@kobalte/core`, `nanostores`)
- Key reference packages: `repos/effect/packages/effect/`, `repos/effect/packages/platform/`, `repos/effect/packages/platform-node/`, `repos/kobalte/packages/core/`, `repos/nanostores/`
- Key NixOS reference paths: `repos/nixpkgs-26.11/nixos/modules/services/`, `repos/nixpkgs-unstable/nixos/modules/services/`, `repos/nixpkgs-26.11/pkgs/`
- Key home-manager reference paths: `repos/home-manager/modules/programs/`, `repos/home-manager/modules/services/`, `repos/home-manager/modules/targets/` — prefer these over reading `/nix/store/*-home-manager-source`

### Adding a New Vendored Submodule

**Pick the mechanism by provisioning cost — there is no fixed size bar.** Small-to-mid
upstreams (everything currently in `repos/` except the eight reference clones) stay **shallow
submodules** per the workflow below. Trees whose per-worktree clone cost dominates
provisioning time (wave 2 migrated trees from 112 MB up to 7.5 GB) must instead follow the
**reference-clone pattern**: add a `{name, url, rev}` entry to `repos/reference-repos.json`,
add `repos/<name>` to `.gitignore`, and `scripts/reference-repos.sh ensure` maintains one
shared cache clone symlinked into every checkout (`docs/reference-repos.md`). Submodules
re-clone per worktree — exactly the cost the reference-clone mechanism exists to avoid (the
two nixpkgs submodules migrated off in 2026-12
wave 1; `openclaw`, `opencode`, `t3code`, `astro`, `effect`, `kanidm` — together ~99% of the
remaining per-worktree clone cost — in wave 2).

Vendor new upstreams as **shallow git submodules** pinned to an exact upstream
commit — the tag nixpkgs builds (apps) or the `flake.lock` rev (distro repos).
Submodule contents are excluded from Nix's flake-source ingestion, so vendored
trees never bloat builds or deploy copies:

```sh
# 1. shallow-fetch the exact pin into place (GitHub supports want-by-sha)
git init repos/<name>
git -C repos/<name> remote add origin <git-url>
git -C repos/<name> fetch --depth 1 origin <tag-or-sha>
git -C repos/<name> checkout FETCH_HEAD

# 2. register the submodule (reuses the existing checkout)
git submodule add <git-url> repos/<name>
git config -f .gitmodules submodule.repos/<name>.shallow true
# lock-backed repos also record their branch, e.g.:
# git config -f .gitmodules submodule.repos/<name>.branch nixos-unstable

# 3. commit
git add .gitmodules repos/<name>
git commit --no-verify -m "repos: vendor <name> at <tag-or-sha>"
```

Never vendor with `git subtree`: subtree content lands inside the superproject
tree and is ingested into every flake source (~2 GB per deploy copy before the
2026-11 submodule conversion). Add the new repo to the table above.

### Keeping Vendored Submodules Up To Date

The vendored submodules — and the reference clones — are **not**
refreshed automatically and drift stale over time. Before relying on vendored
source as a reference — especially for an upstream whose behavior changed
across versions — **re-pin first**, then
confirm it matches the version this repo actually builds.

> **Critical: corroborate the vendored version with the pinned Nix distro.**
> Reference source is only trustworthy if it matches the version NixOS builds.
> The main `nixpkgs` input is pinned to **`nixos-26.11`** (see `flake.lock`),
> and app-specific packages pin an exact upstream version. A vendored checkout
> at `master`/`-dev` can describe APIs, CLI flags, or module options that do
> **not** exist in the version you deploy — leading to confidently wrong
> guidance. Always check the version skew.

Re-pin an app tree to the version this repo actually builds, not `master`. Four of the six
app **reference clones** (`openclaw`, `opencode`, `t3code`, `kanidm`) track **the tag nixpkgs
builds**; `effect` and `astro` are NOT built by nixpkgs here — they track the **workspace npm
pins** (`effect` exact `4.1.2`; `astro` `^6.4.2` — vendored tree currently 7.0.8, a recorded
skew; also see the recorded opencode deploy lag — `docs/reference-repos.md` § "Known pin
drift"). All six re-pin via the script — resolve the version to a sha (npm releases resolve
via their git tag), and it fetches into the shared cache, checks out, and rewrites the
manifest (commit that):

```sh
# 1. find the version nixpkgs 26.11 builds:
#    repos/nixpkgs-26.11/pkgs/servers/kanidm/1_12.nix -> version = "1.12.4";
# 2. resolve the tag to a sha (tail -1 picks the ^{} commit line for
#    annotated tags; the script dereferences to the commit sha either way):
sha=$(git ls-remote https://github.com/kanidm/kanidm.git refs/tags/v1.12.4 | tail -1 | cut -f1)
# 3. re-pin (full 40-hex shas only) and commit the manifest:
reference-repos update kanidm "$sha"
git add repos/reference-repos.json
git commit --no-verify -m "repos(kanidm): re-pin reference clone to v1.12.4"
```

App repos that remain **submodules** (`step-ca`, `step-cli`, `puppeteer`, …)
keep the gitlink flow — shallow-fetch the exact tag, checkout, stage:

```sh
# (hypothetical bump for illustration — nixpkgs 26.11 currently builds v0.30.2,
#  which is what the vendored table records)
git -C repos/step-ca fetch --depth 1 origin v0.30.3
git -C repos/step-ca checkout FETCH_HEAD
git add repos/step-ca
git commit --no-verify -m "repos(step-ca): re-pin to v0.30.3"
```

The **lock-backed** repos pin the exact rev recorded in `flake.lock` — not a branch tip. The
two nixpkgs trees are **reference clones**: whenever `nix flake update` moves one of those
inputs, re-point the pin via the script (fetches into the shared cache, checks out, rewrites
the manifest), then commit the manifest change:

```sh
rev=$(jq -r '.nodes["nixpkgs-unstable"].locked.rev' flake.lock)
reference-repos update nixpkgs-unstable "$rev"   # or: bash scripts/reference-repos.sh update ...
git add repos/reference-repos.json
git commit --no-verify -m "repos(nixpkgs-unstable): re-pin reference clone to $rev"
```

`home-manager` and `nix-darwin` remain submodules — re-point those the old way (fetch the
rev into the submodule, checkout, `git add repos/<name>` gitlink):

```sh
git -C repos/home-manager fetch --depth 1 origin "$rev"
git -C repos/home-manager checkout FETCH_HEAD
git add repos/home-manager
```

(For the root `nixpkgs` input, resolve the node name via
`.nodes[.root].inputs.nixpkgs` — flake.lock dedupes it to `nixpkgs_N`.)

Notes:

- Submodules and reference clones both sit in **detached HEAD** by design — never commit inside
  `repos/<name>`; the superproject tracks only the submodule gitlink SHA or (for reference
  clones) the pin in `repos/reference-repos.json`.
- Re-pinning a submodule is a normal gitlink commit (a reference-clone re-pin
  is a one-line `repos/reference-repos.json` commit), never a merge — unlike
  the old subtree workflow neither copies vendored file contents into
  superproject history.
- Never reformat or edit files under `repos/` — they are read-only upstream.
- After a nixpkgs bump that changes an app's pinned version, re-pin that app's
  submodule or reference clone to the new tag so the two stay corroborated.
- Quick version check after re-pinning: compare the app's `Cargo.toml`/`go.mod`/
  `package.json` version against the `version = "..."` in the corresponding
  `repos/nixpkgs-26.11/pkgs/.../<name>.nix`.

## Service Architecture

Services are split across two packages:

| Package                 | Contains                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `homelab-services`      | Service & config **definitions** (interfaces, Context tags, errors, accessor functions)     |
| `homelab-services-node` | Service & config **implementations** (Layers, Impl classes), and **shell** aggregate layers |

### Directory Layout

```
homelab-services/src/
├── services/       # Service definitions (FooService.ts)
├── config/         # Config definitions (env.ts, api-key-config.ts, etc.)
├── schemas/        # Effect Schemas
├── errors/         # Tagged errors
├── middleware/     # Middleware definitions
└── index.ts        # Barrel exports

homelab-services-node/src/
├── layers/         # Service/config implementations (foo-service.ts exports FooServiceLive)
├── config/         # Config implementations
├── shell/          # Aggregate layers grouped by domain
└── index.ts
```

## Service Definition Pattern (`homelab-services`)

A service definition file contains:

1. A **URI constant** (path-based): `"homelab-api/services/<domain>/<ServiceName>"`
2. **Tagged errors** (if any): `class FooError extends Data.TaggedError("FooError")<{...}>()`
3. An **interface** with suffix `Def`: `interface FooServiceDef { ... }`
4. A **Context tag** class (Effect v4): `class FooService extends Context.Service<FooService, FooServiceDef>()(FooServiceId)`
5. **Accessor functions** that lift methods into Effect (with `{@inheritDoc}` JSDoc), built
   with `Effect.fn("<ServiceName>.<method>")` so every call carries an otel span

```typescript
import { Context, Data, Effect } from "effect"

export const FooServiceId = "homelab-api/services/foo/FooService"

export class FooError extends Data.TaggedError("FooError")<{ readonly error: unknown }> {}

export interface FooServiceDef {
  readonly doSomething: (input: string) => Effect.Effect<string, FooError>
}

export class FooService extends Context.Service<FooService, FooServiceDef>()(FooServiceId) {
}

/** {@inheritDoc FooServiceDef.doSomething} */
export const doSomething = Effect.fn("FooService.doSomething")(function*(
  input: string,
): Effect.fn.Return<string, FooError, FooService> {
  const svc = yield* FooService
  return yield* svc.doSomething(input)
})
```

> **Effect v4 note:** the tag is `Context.Service<Self, Def>()(Id)` — the v3
> `Context.Tag(Id)<Self, Def>()` form is gone. `.Service` (the Def type) is still
> reachable as `typeof FooService.Service` for constructor annotations.

````
For services with multiple methods, use spread params for accessor functions:

```typescript
export const authenticate = Effect.fn("AuthenticationService.authenticate")(function*(
  ...params: Parameters<AuthenticationServiceDef["authenticate"]>
): Effect.fn.Return<Identity, AuthenticationError, AuthenticationService> {
  const svc = yield* AuthenticationService
  return yield* svc.authenticate(...params)
})
```

Annotate the generator's return type with `Effect.fn.Return<A, E, R>` — same `A/E/R`
as the old `Effect.Effect<A, E, R>` accessor signature — so the public type stays exact.
For methods that return plain values (not Effects), just `return svc.method(...params)`
without `yield*`. For accessors of **generic** Def methods (e.g.
`FineGrainedAuthorizationService.refine<E, R>`), keep the outer `export function` with
its generics and return `Effect.fn(...)(function*(...) {...})` from it, passing the
generic params explicitly (`svc.refine<E, R>(...)(effect)`).
````

## Service Implementation Pattern (`homelab-services-node`)

An implementation file exports a **Layer** and contains a **private Impl class**.

### Simple (no dependencies) — `Layer.succeed`

When no Effect dependencies are needed, the Impl class comes **before** the layer:

```typescript
import { Layer } from "effect"
import { Services } from "homelab-services"

class FooServiceImpl implements Services.FooService.FooServiceDef {
  doSomething(input: string) {
    return Effect.succeed(input.toUpperCase())
  }
}

export const FooServiceLive = Layer.succeed(
  Services.FooService.FooService,
  new FooServiceImpl(),
)
```

### With dependencies — `Layer.effect`

When dependencies are needed, the layer comes **first** (yields dependencies), then the Impl class follows:

```typescript
import { Effect, Layer } from "effect"
import { Config, Services } from "homelab-services"

export const FooServiceLive = Layer.effect(
  Services.FooService.FooService,
  Effect.gen(function*() {
    const env = yield* Config.Env.Env
    const bar = yield* Services.BarService.BarService
    return new FooServiceImpl(env, bar)
  }),
)

class FooServiceImpl implements Services.FooService.FooServiceDef {
  constructor(
    private readonly env: typeof Config.Env.Env.Service,
    private readonly bar: typeof Services.BarService.BarService.Service,
  ) {}

  doSomething(input: string) {
    return Effect.gen({ self: this }, function*() {
      // use this.env, this.bar, etc.
      return input
    })
  }
}
```

Key rules:

- The Impl class is **never exported**
- Dependencies are `yield*`'d in the layer effect and passed via constructor
- Type constructor params with `typeof Services.Foo.Foo.Service`
- Use `Effect.gen({ self: this }, function*() { ... })` in methods that reference `this`
  (Effect v4 — the v3 `Effect.gen(this, ...)` form is gone)
- Inter-layer dependencies are wired in shell aggregates, not inline with `Layer.provide`

## Shell Aggregates (`homelab-services-node/src/shell/`)

Shell files compose related layers into domain-specific aggregates. This is where inter-layer dependencies are wired using `Layer.provide`, `Layer.provideMerge`, and `Layer.merge`:

```typescript
// shell/authentication.ts
import { Layer } from "effect"
import { AuthenticationServiceLive } from "../layers/authentication-service.js"
import { ClaimCheckServiceLive } from "../layers/claim-check-service.js"
import { OIDCAuthenticationServiceLive } from "../layers/oidc-authentication-service.js"
import { TokenIssuerServiceLive } from "../layers/token-issuer-service.js"

export const Aggregate = AuthenticationServiceLive.pipe(
  Layer.provide(OIDCAuthenticationServiceLive),
  Layer.provideMerge(ClaimCheckServiceLive),
  Layer.provideMerge(TokenIssuerServiceLive),
)
```

Shell aggregates are re-exported from `shell/index.ts` as namespaces:

```typescript
export * as Authentication from "./authentication.js"
export * as Authorization from "./authorization.js"
export * as Crypto from "./crypto.js"
export * as ProfilePayload from "./profile-payload.js"
```

### `Layer.provide` vs `Layer.provideMerge` in Aggregates

Understanding the distinction is critical for correct dependency wiring:

- **`Layer.provide(dep)`** — feeds `dep` as an input to the layer being piped. The dependency is consumed but NOT included in the aggregate's output. Handlers cannot `yield*` it directly.
- **`Layer.provideMerge(dep)`** — provides `dep` as an input AND merges it into the output. Downstream consumers (including handlers) CAN `yield*` it.

```typescript
// CertificateServiceLive is provided as input only — NOT in aggregate output
const ServiceDeps = RootPayloadServiceLive.pipe(
  Layer.provideMerge(CertificateServiceLive), // available to sibling deps
)

export const Aggregate = CertProfileServiceLive.pipe(
  Layer.provide(ServiceDeps), // ServiceDeps consumed, NOT exposed
)
```

In this example, `CertificateService` is available to layers inside `ServiceDeps` and to `CertProfileServiceLive`, but handlers using this aggregate cannot `yield* CertificateService` directly. If a handler needs it, provide it separately in `main.ts` via `Layer.provide(Layers.CertificateService.CertificateServiceLive)`.

## Config Definition Pattern

Configs follow the same Def/Tag/accessor pattern as services:

```typescript
export interface EnvDef {
  readonly originUrl: URL
  readonly hmacSecretFilePath: Option.Option<string>
}

export class Env extends Context.Service<Env, EnvDef>()("homelab-api/config/env/Env") {}

export const originUrl = Env.pipe(Effect.map((_) => _.originUrl))
```

Config implementations are in `homelab-services-node/src/config/` and exported as layers (e.g. `ApiKeyConfigLive`).

## General Effect Conventions

- Use `Option<T>` (never empty strings or null) for values that may be absent
- Use `Data.TaggedError` for all typed errors
- Use `Effect.gen` + `yield*` for sequencing effects
- Use `Effect.try` / `Effect.tryPromise` for wrapping fallible operations
- Use `Schema.decode` for runtime validation
- Use `HashMap` over plain objects when keys are dynamic
- Import from `homelab-services` using namespace barrel: `import { Config, Services, Schemas } from "homelab-services"`
