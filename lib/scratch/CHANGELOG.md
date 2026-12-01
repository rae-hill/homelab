# @rae-hill/scratch [0.2.0](https://github.com/rae-hill/homelab/compare/@rae-hill/scratch@0.1.0...@rae-hill/scratch@0.2.0) (2026-12-01)


### Bug Fixes

* **scratch:** README reflects published 0.1.0 + corrected release docs ([61f2f92](https://github.com/rae-hill/homelab/commit/61f2f92012e026eb888b5db4d402e4e79ec9da92))


### BREAKING CHANGES

* **scratch:** -> major (the 0.x policy bumps minor), and now documents
  the --staged approval flow and release-commit/tag pushback
- lib/README.md: scratch status -> 0.1.0 published
- plan doc as-built: bootstrap COMPLETE (Path 2); Trusted Publisher is the
  one remaining owner step, with the prepare->tag->publish ordering spelled
  out (a failed CI publish leaves tag+release-commit needing a manual
  republish — configure TP first)

Typed 'fix', not 'docs', deliberately: docs: commits don't trigger releases
under the analyzer rules, and this doubles as the first end-to-end test of
the repaired CI pipeline — expected outcome: @rae-hill/scratch@0.1.1,
published STAGED via OIDC with provenance.
