**@rae-hill/symbol**

---

# @rae-hill/symbol

`@rae-hill/symbol` — one shared unique symbol, published once and frozen.

The purpose of this package is _identity across package boundaries_. Separate
libraries each declare their own classes and need a common marker key to brand
them with, so a value can be recognised as "one of the declared things" without
`instanceof` — which fails across duplicate copies of a module and across
realms. Sharing the key requires sharing a package.

It uses `Symbol()` rather than `Symbol.for()`, deliberately. `Symbol.for` reads
and writes the **realm-global symbol registry**, which is keyed by plain
string: any code anywhere that guesses the key can obtain the very same symbol,
so the brand becomes forgeable and the nominal guarantee is only as strong as
the secrecy of a string literal that ships in the published bundle. A private
`Symbol()` is capability-based instead — the only way to obtain it is to import
it — which is the entire point of branding.

The usual argument for `Symbol.for` is that it survives a package appearing
twice in a dependency tree, where two module evaluations would mint two
different symbols. That hazard is designed out here rather than mitigated: this
package is published **exactly once**, so no consumer can have two versions of
it, and it is **ESM-only**, which removes the dual CJS/ESM package that is the
common way a single version gets evaluated twice. Given that, `Symbol.for`
would trade a real weakness — a forgeable brand — for protection against
something that cannot occur.

## Type Aliases

- [TypeSymbol](type-aliases/TypeSymbol.md)

## Variables

- [TypeSymbol](variables/TypeSymbol.md)
