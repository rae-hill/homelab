# `@rae-hill/symbol`

One shared unique symbol, published once and frozen.

```ts
import { TypeSymbol } from "@rae-hill/symbol"

class Declared {
  readonly [TypeSymbol]: TypeSymbol = TypeSymbol
}

const isDeclared = (u: unknown): u is { readonly [TypeSymbol]: TypeSymbol } =>
  typeof u === "object" && u !== null && TypeSymbol in u
```

## Why a package for one symbol

So that separate libraries can brand their declared classes with the _same_ key
and recognise each other's values without `instanceof` — which fails across
duplicate copies of a module and across realms.

## Why `Symbol()` and not `Symbol.for()`

`Symbol.for` reads and writes the **realm-global symbol registry**, keyed by
plain string. Any code anywhere that guesses the key gets the identical symbol,
so the brand is forgeable — and the "secret" is a string literal that ships in
the published bundle. A private `Symbol()` is capability-based: the only way to
obtain it is to import it, which is the entire point of nominal branding.

The standard argument for `Symbol.for` is that it survives a package appearing
twice in a dependency tree, where two module evaluations would mint two
different symbols. That hazard is **designed out here rather than mitigated**:

- the package is published **exactly once**, so no consumer can hold two
  versions of it;
- it is **ESM-only**, which removes the dual CJS/ESM package that is the usual
  way a single version gets evaluated twice.

So `Symbol.for` would trade a real weakness for protection against something
that cannot occur.

The string argument is a **description, not a key**. It shows up in
`TypeSymbol.description`, in `String(TypeSymbol)` and in debugger output, and
that is all: two symbols with the same description are still different symbols,
which is exactly the property wanted here.

## Stability

**This export is frozen.** If another marker is ever needed, add a new export
and leave this one alone. The description is namespaced with the package name
(`@rae-hill/homelab/symbol#TypeSymbol`) so debug output identifies where a brand
came from; unlike a registry key, changing it would not break identity, but it is
treated as frozen so debug output and anything matching on it stay stable.

## Tests

The suite pins both properties the package exists to provide:

- **identity** — a second import of the module yields the identical symbol, which
  is what makes cross-package branding work;
- **unforgeability** — `Symbol.keyFor(TypeSymbol)` is `undefined`, and both
  `Symbol(description)` and `Symbol.for(description)` produce a value that is
  `not.toBe(TypeSymbol)` and fails a brand check.

That second group is the one that matters: a `Symbol.for`-based implementation
would pass every other test here and quietly lose the guarantee.

No runtime dependencies.

## Development

```sh
yarn workspace @rae-hill/symbol test        # vitest
yarn workspace @rae-hill/symbol typecheck   # tsc -b
yarn workspace @rae-hill/symbol build       # rslib build (publint + attw)
yarn workspace @rae-hill/symbol docs        # TypeDoc -> docs/v0.1/
yarn workspace @rae-hill/symbol docs:dev    # RsPress live server
```
