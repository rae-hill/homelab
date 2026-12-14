// Per-package presence of a semantic-release config guarantees MSR picks up
// the PRIVATE-package pipeline (versions/tags/changelogs only — never
// published) regardless of config-discovery order. Single source of truth:
// the root release-packages.config.js.
export { default } from "../../release-packages.config.js"
