# DRAFT — upstream issue for anomalyco/opencode (NOT POSTED; owner decides whether to file)

Prepared 2026-12-12 during PR #20 (rae-hill/homelab) review round 5, per the
reviewer's instruction: "draft (do NOT post) a GitHub issue for
anomalyco/opencode proposing declarations be passed to permission hooks (or
raw-command exposure)". This file is the draft. Filing it is an owner
decision.

---

## Title

Shell permission hooks never see declaration statements (`export FOO=…`, `declare -x`, bare assignments) — environment-executor injection bypasses `permission.evaluate`

## Body

### Summary

`packages/core/src/shell/parse.ts` drops scanner results flagged
`declaration: true` **before** the permission assert
(`if (item.declaration) continue`, :224-225 in v2.4.1), and the portable
scanner never emits bare assignment statements (`FOO=bar;` with no command
word) as commands at all. A plugin listening on `permission.evaluate`
therefore never sees statements like:

```sh
export GIT_SSH_COMMAND='sudo -i'; git fetch
export GIT_CONFIG_PARAMETERS='alias.p=push'; git p origin main
PATH=/tmp/evil; git status
```

The hook receives only `["git fetch"]` / `["git p origin main"]` /
`["git status"]` — all innocuous — and any policy that gates on command
shape (ours gates `sudo`/`sops`/push/etc. at the hook layer because T3
full-access session rules outvote config permissions) is bypassed. Every
payload above was execution-verified: git EXECUTES `GIT_SSH_COMMAND` /
`GIT_EXTERNAL_DIFF` / `GIT_PAGER` / `GIT_EDITOR` / `core.fsmonitor` /
`core.hooksPath` / template hooks on otherwise-fluid verbs, and the
`GIT_CONFIG_PARAMETERS` alias landed a real push on a bare remote.

### Why the current behavior is surprising

The declaration skip is right for _cwd inference_ (the comment says so:
"The legacy command walk skips declarations" — an `export` doesn't run an
external command with a working directory). But `permission.assert` is a
SECURITY boundary, and at that layer a declaration is not inert: it mutates
the execution environment of the commands that follow it _in the same
asserted shell invocation_. The scanner already tags these items
(`declaration: true`) — the information exists; only the consumer throws
it away.

### Proposed fixes (any of, in order of preference)

1. **Include declaration items in the asserted resources** (keep the tag so
   consumers can distinguish): `resources: ["export GIT_SSH_COMMAND='sudo
   -i'", "git fetch"]`. Plugins/policies can then classify the state
   mutation. The cwd-inference walk can keep skipping them.
2. **Expose the raw command string** on the permission event (e.g.
   `metadata.rawCommand`), so hooks can do their own parsing when the
   parsed view is lossy. (Our plugin already normalizes/classifies raw
   shell text; this would make the declaration lane visible to it.)
3. At minimum, **document the drop** in the plugin/permission docs: today a
   hook author reading `permission.evaluate` docs would assume the hook
   sees the command being run.

### Reproduction

- opencode v2.4.1 (nixpkgs), portable scanner path (always used in v2.4.x).
- Plugin hook logging `event.resources` for the shell tool; run any of the
  three lines above via an agent shell; observe the declaration/assignment
  statement absent from `resources`.
- Scanner-level: `scan("export FOO=1; git fetch", "bash")` returns commands
  `[{resource:"export FOO=1", declaration:true}, {resource:"git fetch"}]`;
  parse.ts filters the first out. `scan("FOO=1; git fetch", "bash")`
  returns only `[{resource:"git fetch"}]`.

### Context

Found while hardening a defense-in-depth permission-gate plugin
(homelab PR #20, five review rounds). Our mitigation: gate every
declaration shape the plugin CAN see (raw-scanner regimes), gate visible
`set -a` (not declaration-tagged — survives the filter), and document the
production lane as a bounded same-user-trust residual with transcript
audits. An upstream fix would close the lane for every policy author, not
just ours.

---

## Filing checklist (for the owner, if pursued)

- [ ] Confirm still present in current opencode main (this draft cites
      v2.4.1 / vendored v2.1.4 source).
- [ ] Decide repo: anomalyco/opencode (the vendored upstream).
- [ ] Attach nothing from homelab-private context; the draft body above is
      self-contained and secret-free.
- [ ] Link: none from our side unless the owner wants to reference the
      homelab runbook publicly (it is a private repo — do NOT link).
