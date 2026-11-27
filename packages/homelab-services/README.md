# homelab-services

Runtime-agnostic **definitions** for every Effect service, config, schema, error, and HTTP
middleware in the homelab stack. This package contains no implementations and touches no Node or
browser APIs — it is safe to import from the backend, the frontends, and tests alike.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Place in the monorepo

```
shared (schemas/constants)  ──►  homelab-services (DEFINITIONS)
                                     │
                     ┌───────────────┴───────────────┐
             homelab-services-node           homelab-services-browser
             (Node implementations)          (browser implementations)
                     │                               │
              homelab-server                  frontends (resume, …)
```

`homelab-api` also builds on this package: endpoint definitions reuse its schemas, tagged errors,
and auth middleware, so the HTTP contract and the service layer share one type vocabulary.

## Directory layout

```
src/
├── services/     # Service definitions (e.g. authentication-service.ts, wifi-config-service.ts)
├── config/       # Config definitions (env.ts, api-key-config.ts, profile-uuid-config.ts, …)
├── schemas/      # Effect Schemas shared by services and API endpoints
├── errors/       # Tagged errors (including HttpApi error schemas)
├── middleware/   # HttpApi middleware definitions (auth, basic auth) + CurrentIdentity
├── utils/        # Pure helpers
└── index.ts      # Barrel exports (Config, Services, Schemas, ApiErrors, Middleware, …)
```

There is also a `./resource-uris` export (`src/resource-uris.ts`): the registry of endpoint URI
strings used for fine-grained authorization. `homelab-api` endpoints augment it via declaration
merging (`declare module "homelab-services/resource-uris"`), and handlers pass the URI to
`AuthorizationService.canView`.

## The definition pattern

Each service file contains, in order:

1. **URI constant** — path-based: `"homelab-api/services/<domain>/<ServiceName>"`
2. **Tagged errors** — `class FooError extends Data.TaggedError("FooError")<{ … }>()`
3. **`Def` interface** — the service contract: `interface FooServiceDef { … }`
4. **Context tag** — Effect v4 form:
   `class FooService extends Context.Service<FooService, FooServiceDef>()(FooServiceId)`
5. **Accessor functions** — built with `Effect.fn("FooService.doSomething")` so every call carries
   an OTel span, annotated with `Effect.fn.Return<A, E, R>`, and documented with
   `{@inheritDoc FooServiceDef.doSomething}`

```ts
export const doSomething = Effect.fn("FooService.doSomething")(function*(
  input: string,
): Effect.fn.Return<string, FooError, FooService> {
  const svc = yield* FooService
  return yield* svc.doSomething(input)
})
```

Callers use the accessors (`Services.FooService.doSomething("x")`) rather than yielding the tag,
which keeps tracing consistent and the requirement types exact.

Configs follow the same Def/tag pattern with plain-value fields (e.g. `Env.originUrl`), exposed
via derived accessors (`Env.pipe(Effect.map((_) => _.originUrl))`).

## Conventions

- `Option<T>` for values that may be absent — never empty strings or `null` as sentinels
- `Data.TaggedError` for all typed errors
- `HashMap` over plain objects for dynamic keys
- Consumers import through the namespace barrel: `import { Config, Services, Schemas } from "homelab-services"`

Implementations live in [`homelab-services-node`](../homelab-services-node) (server) and
[`homelab-services-browser`](../homelab-services-browser) (browser). For the full pattern
reference — including `Layer.provide` vs `Layer.provideMerge` in shell aggregates — see the
`effect-services` skill in `.opencode/skills/`.

## Scripts

```sh
yarn workspace homelab-services lint
yarn workspace homelab-services typecheck
yarn workspace homelab-services circular   # madge circular-dependency check
```
