# homelab-services-browser

Browser-runtime **implementations** of a small subset of the service definitions declared in
[`homelab-services`](../homelab-services) — the ones whose state belongs in the browser rather
than on the server. Currently: a localStorage-backed tailor entry store and preset snapshot
service (used by the `resume` package's tailoring UI).

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Directory layout

```
src/
├── layers/
│   ├── tailor-entry-store-service.ts  # TailorEntryStoreServiceLive
│   ├── preset-snapshot-service.ts     # PresetSnapshotServiceLive (+ storage key)
│   └── index.ts
└── index.ts                           # Barrel: `Layers`
```

## Pattern: storage as a port

Layer constructors take a minimal storage **port** (`getItem`/`setItem`/`removeItem`) instead of
touching `window.localStorage` directly. That keeps the services testable (in-memory port in
vitest) and lets the consumer decide where state lives.

## Consuming from a frontend

The `resume` package composes the layers in `src/state/services.ts`: it lazily builds and caches a
combined layer over `window.localStorage` (returning `undefined` during SSR), then exposes
`runBrowser(program)` which runs an Effect with both services provided and returns a Promise at
the React boundary:

```ts
import { Layers } from "homelab-services-browser"

const layer = Layer.merge(
  Layers.TailorEntryStoreServiceLive(port),
  Layers.PresetSnapshotServiceLive(port),
)
```

If you need browser-side state elsewhere, define the service in `homelab-services` first, then
add its implementation here — mirroring the Node split so the interface stays runtime-agnostic.

## Scripts

```sh
yarn workspace homelab-services-browser lint
yarn workspace homelab-services-browser typecheck
yarn workspace homelab-services-browser test
```
