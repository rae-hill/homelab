# @rae-hill/scratch

[![npm](https://img.shields.io/npm/v/%40rae-hill%2Fscratch)](https://www.npmjs.com/package/@rae-hill/scratch)

Proof-of-concept library for this repo's `lib/*` → npm publishing pipeline — and its living
end-to-end test. `0.1.0` was bootstrapped manually on 2026-11-30 (token auth; first versions
ship without provenance by design). Every release from here on is fully automated:
semantic-release → OIDC Trusted Publishing → provenance → staged on npmjs.com for approval.

## Install

```sh
npm install @rae-hill/scratch
```

## Usage

```ts
import { clamp, greet, slugify, sum } from "@rae-hill/scratch"

greet("world") // => "Hello, world!"
slugify("Crème Brûlée — Recipe!") // => "creme-brulee-recipe"
clamp(15, 0, 10) // => 10
sum([1, 2, 3]) // => 6
```

## Development (inside this monorepo)

```sh
yarn workspace @rae-hill/scratch build       # RsLib → dist/ (runs publint + arethetypeswrong)
yarn workspace @rae-hill/scratch docs        # TypeDoc markdown → docs/v<major>.<minor>/ (committed)
yarn workspace @rae-hill/scratch docs:dev    # RsPress site preview (HTML output is gitignored)
yarn workspace @rae-hill/scratch test
```

## Releases

Fully automated on push to `main` — conventional commits touching `lib/scratch/**` drive the
version (`fix:` → patch, `feat:` → minor; under the repo's 0.x policy a `BREAKING CHANGE` bumps
**minor**, not major — see `zeroMajorReleaseRules` in the root `release.config.js`). CI publishes
via npm Trusted Publishing (OIDC, provenance attached — no npm token exists anywhere) with
`--staged`: each new version lands on npm **staged** and goes live once approved on npmjs.com.
The release commit (version, CHANGELOG, regenerated docs) and the `@rae-hill/scratch@<version>`
tag are pushed back to `main` — a plain `git pull` resyncs. Never edit `version` or create
release tags by hand. Manual/bootstrap publishes: `scripts/manual-release.sh` (see its header);
full design: `docs/npm-lib-publishing-plan.md`.

## License

MIT
