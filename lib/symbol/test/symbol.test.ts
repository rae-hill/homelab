import { describe, expect, it } from "vitest"
import { TypeSymbol } from "../src/index.js"

/**
 * These tests pin the two properties the package exists to provide:
 *
 * 1. IDENTITY — every import in a realm gets the same symbol, so a brand written
 *    by one library is recognised by another.
 * 2. UNFORGEABILITY — the symbol is NOT in the global registry, so knowing its
 *    description string is not enough to obtain it.
 *
 * Property 2 is the reason this package uses `Symbol()` rather than
 * `Symbol.for()`, so it is tested directly rather than assumed: a
 * `Symbol.for`-based implementation would pass every other test here and quietly
 * lose the guarantee.
 */

const DESCRIPTION = "@rae-hill/homelab/symbol#TypeSymbol"

describe("TypeSymbol", () => {
  it("is a symbol", () => {
    expect(typeof TypeSymbol).toBe("symbol")
  })

  it("carries the frozen description", () => {
    // The description is a debug label, not an identity key. Pinning it keeps
    // accidental renames visible, since a rename would silently change debugger
    // output and String(TypeSymbol) for every consumer.
    expect(TypeSymbol.description).toBe(DESCRIPTION)
    expect(String(TypeSymbol)).toBe(`Symbol(${DESCRIPTION})`)
  })

  it("is NOT registered in the global symbol registry", () => {
    // Symbol.keyFor returns undefined for a symbol that did not come from
    // Symbol.for. This is the assertion that would fail if the implementation
    // were switched to Symbol.for.
    expect(Symbol.keyFor(TypeSymbol)).toBeUndefined()
  })

  it("cannot be forged from its description", () => {
    // The core property: a symbol built from the same string is a DIFFERENT
    // symbol. Under Symbol.for these two would be identical, and any code that
    // guessed the string could mint a value passing every brand check.
    const forged = Symbol(DESCRIPTION)
    expect(forged).not.toBe(TypeSymbol)
    expect(Symbol.for(DESCRIPTION)).not.toBe(TypeSymbol)

    const branded = { [TypeSymbol]: TypeSymbol }
    expect(TypeSymbol in branded).toBe(true)
    expect(forged in branded).toBe(false)
  })
})

describe("identity across imports", () => {
  it("is the same symbol when the module is imported again", async () => {
    // ESM caches module instances per realm, so a second import must yield the
    // identical symbol. This is the property that makes cross-package branding
    // work, and it is why the package being ESM-only and published once is
    // load-bearing rather than incidental.
    const again = await import("../src/index.js")
    expect(again.TypeSymbol).toBe(TypeSymbol)
  })
})

describe("branding a declared class", () => {
  class Temperature {
    readonly [TypeSymbol]: typeof TypeSymbol = TypeSymbol
    constructor(readonly celsius: number) {}
  }

  const isDeclared = (u: unknown): u is { readonly [TypeSymbol]: typeof TypeSymbol } =>
    typeof u === "object" && u !== null && TypeSymbol in u

  it("recognises a branded instance", () => {
    expect(isDeclared(new Temperature(21))).toBe(true)
  })

  it("rejects a structurally similar but unbranded value", () => {
    // The point of nominal branding: same shape, no brand, not accepted.
    expect(isDeclared({ celsius: 21 })).toBe(false)
  })

  it("rejects a value branded with a forged key", () => {
    expect(isDeclared({ [Symbol(DESCRIPTION)]: TypeSymbol, celsius: 21 })).toBe(false)
  })

  it("works as a computed property key", () => {
    const t = new Temperature(21)
    expect(t[TypeSymbol]).toBe(TypeSymbol)
    expect(t.celsius).toBe(21)
  })
})
