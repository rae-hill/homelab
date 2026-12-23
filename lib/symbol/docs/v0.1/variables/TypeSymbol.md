[**@rae-hill/symbol**](../README.md)

---

[@rae-hill/symbol](../README.md) / TypeSymbol

# Variable: TypeSymbol

> `const` **TypeSymbol**: unique `symbol`

Defined in: [index.ts:76](https://github.com/rae-hill/homelab/blob/main/lib/symbol/src/index.ts#L76)

The shared type-marker symbol.

## Since

0.1.0

## Remarks

Declared `unique symbol` so TypeScript treats it as a nominal literal type
rather than the wide `symbol` type, which is what makes it usable as a computed
property key with a precise type — `readonly [TypeSymbol]: TypeSymbol` is a key
no other value can accidentally satisfy. `unique symbol` is only inferred for a
`const` initialised by a call to `Symbol()` or `Symbol.for()`, and the explicit
annotation keeps it from widening if the initialiser is ever refactored.

The string argument is a **description, not a key**. It surfaces in
`TypeSymbol.description`, in `String(TypeSymbol)`, and in debugger output, and
that is all it does: two symbols with the same description are still different
symbols, which is precisely the unforgeability this package wants. It is
namespaced with the package name so debug output identifies where the brand
came from. Unlike a `Symbol.for` registry key, changing it would not break
identity across copies — but it is treated as frozen anyway, so that debug
output and any consumer matching on it stay stable.

The emitted declaration is `export declare const TypeSymbol: unique symbol;`.
That `declare` form belongs in the `.d.ts` only: an ambient declaration in
_source_ emits no JavaScript, so consumers would import `undefined` and a
computed key built from it would be keyed on `undefined`.

**This export is frozen.** The package is published once; if another marker is
ever needed, add a new export and leave this one alone.

## Example

```ts
import { TypeSymbol } from "@rae-hill/symbol"

// Brand a declared class so it is recognisable without instanceof.
class Temperature {
  readonly [TypeSymbol]: TypeSymbol = TypeSymbol
  constructor(readonly celsius: number) {}
}

const isDeclared = (u: unknown): u is { readonly [TypeSymbol]: TypeSymbol } =>
  typeof u === "object" && u !== null && TypeSymbol in u

isDeclared(new Temperature(21)) // true
isDeclared({ celsius: 21 }) // false
```
