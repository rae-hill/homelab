# homelab-data

Small pure-data utilities for homelab services — currently a single module, `Lines`: a
depth-tagged line structure for composing indented text payloads (configuration file bodies,
profile contents) without string-concatenation spaghetti.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Layout

```
src/
├── Lines.ts   # The Lines module (see below)
└── index.ts   # Barrel: `export * as Lines from "./Lines.js"`
```

## The `Lines` model

A `Line` is a `[depth, text]` tuple; `Lines` is a readonly array of them. Builders
(`line`, `lines`, `singleton`, `empty`) assemble the structure, and `compile` renders it to a
string with explicit indentation and newline parameters:

```ts
import { Lines } from "homelab-data"

const body = Lines.lines(
  Lines.line(0, "interface = utun"),
  Lines.line(1, "Address = 10.0.0.2/32"),
)

const text = Lines.compile({ indent: "  ", newline: "\n" })(body)
```

Type-level helpers (`NonEmptyLines`, `isNonEmpty`, `fst`) keep "at least one line" invariants in
the type system.

## Consumers

Used by `homelab-services-node` (e.g. the Apple MDM XML printing provider) to build structured
payloads. Keep this package dependency-light and pure — implementations that need runtime
services belong in `homelab-services-node`, not here.

## Scripts

```sh
yarn workspace homelab-data lint
yarn workspace homelab-data typecheck
yarn workspace homelab-data test
```
