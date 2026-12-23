/**
 * `@rae-hill/symbol` — one shared unique symbol, published once and frozen.
 *
 * The purpose of this package is *identity across package boundaries*. Separate
 * libraries each declare their own classes and need a common marker key to brand
 * them with, so a value can be recognised as "one of the declared things" without
 * `instanceof` — which fails across duplicate copies of a module and across
 * realms. Sharing the key requires sharing a package.
 *
 * It uses `Symbol()` rather than `Symbol.for()`, deliberately. `Symbol.for` reads
 * and writes the **realm-global symbol registry**, which is keyed by plain
 * string: any code anywhere that guesses the key can obtain the very same symbol,
 * so the brand becomes forgeable and the nominal guarantee is only as strong as
 * the secrecy of a string literal that ships in the published bundle. A private
 * `Symbol()` is capability-based instead — the only way to obtain it is to import
 * it — which is the entire point of branding.
 *
 * The usual argument for `Symbol.for` is that it survives a package appearing
 * twice in a dependency tree, where two module evaluations would mint two
 * different symbols. That hazard is designed out here rather than mitigated: this
 * package is published **exactly once**, so no consumer can have two versions of
 * it, and it is **ESM-only**, which removes the dual CJS/ESM package that is the
 * common way a single version gets evaluated twice. Given that, `Symbol.for`
 * would trade a real weakness — a forgeable brand — for protection against
 * something that cannot occur.
 *
 * @packageDocumentation
 */

/**
 * The shared type-marker symbol.
 *
 * @since 0.1.0
 * @remarks
 * Declared `unique symbol` so TypeScript treats it as a nominal literal type
 * rather than the wide `symbol` type, which is what makes it usable as a computed
 * property key with a precise type — `readonly [TypeSymbol]: TypeSymbol` is a key
 * no other value can accidentally satisfy. `unique symbol` is only inferred for a
 * `const` initialised by a call to `Symbol()` or `Symbol.for()`, and the explicit
 * annotation keeps it from widening if the initialiser is ever refactored.
 *
 * The string argument is a **description, not a key**. It surfaces in
 * `TypeSymbol.description`, in `String(TypeSymbol)`, and in debugger output, and
 * that is all it does: two symbols with the same description are still different
 * symbols, which is precisely the unforgeability this package wants. It is
 * namespaced with the package name so debug output identifies where the brand
 * came from. Unlike a `Symbol.for` registry key, changing it would not break
 * identity across copies — but it is treated as frozen anyway, so that debug
 * output and any consumer matching on it stay stable.
 *
 * The emitted declaration is `export declare const TypeSymbol: unique symbol;`.
 * That `declare` form belongs in the `.d.ts` only: an ambient declaration in
 * *source* emits no JavaScript, so consumers would import `undefined` and a
 * computed key built from it would be keyed on `undefined`.
 *
 * **This export is frozen.** The package is published once; if another marker is
 * ever needed, add a new export and leave this one alone.
 *
 * @example
 * ```ts
 * import { TypeSymbol } from "@rae-hill/symbol"
 *
 * // Brand a declared class so it is recognisable without instanceof.
 * class Temperature {
 *   readonly [TypeSymbol]: TypeSymbol = TypeSymbol
 *   constructor(readonly celsius: number) {}
 * }
 *
 * const isDeclared = (u: unknown): u is { readonly [TypeSymbol]: TypeSymbol } =>
 *   typeof u === "object" && u !== null && TypeSymbol in u
 *
 * isDeclared(new Temperature(21)) // true
 * isDeclared({ celsius: 21 }) // false
 * ```
 */
export const TypeSymbol: unique symbol = Symbol("@rae-hill/homelab/symbol#TypeSymbol")

/**
 * The type of {@link TypeSymbol}, i.e. `unique symbol`.
 *
 * @since 0.1.0
 * @remarks
 * Exported under the same name so a class can declare the brand idiomatically,
 * with the key and its type spelled identically:
 * `readonly [TypeSymbol]: TypeSymbol`. A `const` and a `type` may share a name
 * because they live in different declaration spaces — value space and type space
 * — so this is not a redeclaration.
 */
export type TypeSymbol = typeof TypeSymbol
