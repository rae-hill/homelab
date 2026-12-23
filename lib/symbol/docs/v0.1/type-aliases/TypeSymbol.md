[**@rae-hill/symbol**](../README.md)

---

[@rae-hill/symbol](../README.md) / TypeSymbol

# Type Alias: TypeSymbol

> **TypeSymbol** = _typeof_ [`TypeSymbol`](../variables/TypeSymbol.md)

Defined in: [index.ts:76](https://github.com/rae-hill/homelab/blob/main/lib/symbol/src/index.ts#L76)

The type of [TypeSymbol](../variables/TypeSymbol.md), i.e. `unique symbol`.

## Since

0.1.0

## Remarks

Exported under the same name so a class can declare the brand idiomatically,
with the key and its type spelled identically:
`readonly [TypeSymbol]: TypeSymbol`. A `const` and a `type` may share a name
because they live in different declaration spaces — value space and type space
— so this is not a redeclaration.
