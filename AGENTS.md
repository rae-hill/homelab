# AGENTS.md

Guidance for AI agents working in this repo (TypeScript/Yarn-workspaces monorepo under
`packages/` — private apps — and `lib/` — publishable `@rae-hill/*` libraries — + NixOS config
under `nix-config/`). Deeper, task-specific guides live in `.opencode/skills/` and load on
demand (see index at the bottom).

## Path Resolution & Navigation

### TypeScript Packages

When the user refers to a package by name in a TypeScript/frontend/backend/test context, resolve to `./packages/<package-name>/src/...`.

| User says                                              | Resolves to                                       |
| ------------------------------------------------------ | ------------------------------------------------- |
| `homelab-frontend/dir/foo.ts`                          | `./packages/homelab-frontend/src/dir/foo.ts`      |
| `homelab-api/dir/foo.ts`                               | `./packages/homelab-api/src/dir/foo.ts`           |
| `homelab-server/dir/foo.ts`                            | `./packages/homelab-server/src/dir/foo.ts`        |
| `homelab-services/dir/foo.ts`                          | `./packages/homelab-services/src/dir/foo.ts`      |
| `homelab-services-node/dir/foo.ts`                     | `./packages/homelab-services-node/src/dir/foo.ts` |
| `shared/dir/foo.ts`                                    | `./packages/shared/src/dir/foo.ts`                |
| `homelab-shared/dir/foo.ts` (legacy name for `shared`) | `./packages/shared/src/dir/foo.ts`                |
| `homelab-data/dir/foo.ts`                              | `./packages/homelab-data/src/dir/foo.ts`          |
| `homelab-e2e-tests/dir/foo.ts`                         | `./packages/homelab-e2e-tests/src/dir/foo.ts`     |

Publishable libraries live under `lib/` instead: `scratch/dir/foo.ts` or `@rae-hill/scratch` →
`./lib/scratch/src/dir/foo.ts`. They are ESM-only, published to npm via semantic-release + OIDC
Trusted Publishing on push to `main` (see the `creating-libs` skill and
`docs/npm-lib-publishing-plan.md`). Never hand-edit their `version` or create release tags.

OpenClaw **agent** skills (loaded by the openclaw gateway on mini, not by coding agents) live at
repo root: `openclaw-skills/<skill-name>/SKILL.md`, packaged by Nix via
`skills.load.extraDirs` (see the `adding-openclaw-skills` skill). Don't confuse them with this
repo's coding-agent skills in `.opencode/skills/`.

### Nix Packages & Config

When the user says "the Nix package for X," resolve to the appropriate service module:

| User says                   | Resolves to                                                    |
| --------------------------- | -------------------------------------------------------------- |
| Nix package for homelab-api | `./nix-config/modules/homelab/homelab-api/package.nix`         |
| Nix package for homelab-ui  | `./nix-config/modules/homelab/homelab-ui/package.nix`          |
| homelab-api systemd service | `./nix-config/modules/homelab/homelab-api/systemd-service.nix` |

### Nix Config Quick Reference

```
nix-config/
├── constants.nix               # Shared constants (ports, URLs, etc.)
├── service-registry.nix        # Service registry
├── lib/                        # Shared Nix helpers (shell.nix)
├── checks/                     # Flake checks (shellcheck.nix)
├── modules/                    # Reusable flake-parts modules by category; module
│                               #   dirs hold their SOPS-encrypted secrets
│                               #   (secrets/<host>.yaml, declared via
│                               #   sops.secrets.<name>.sopsFile — see
│                               #   docs/secretspec-migration-plan.md)
│   ├── ai/                     # AI modules (ai-opencode/, ai-openclaw/, ai-openwebui/,
│   │                           #   ai-ollama, ai-t3code/, ai-wyoming)
│   ├── apps/                   # App modules (apps-habitsync/, apps-home-assistant/,
│   │                           #   apps-it-tools/, apps-jellyfin/, apps-minecraft,
│   │                           #   apps-planka/)
│   ├── data/                   # Data modules (data-postgres/)
│   ├── desktop/                # Desktop modules (GNOME, nvidia, firefox, uxplay, git,
│   │                           #   restic, virtualization, homebrew)
│   ├── editors/                # Editors (editors-nixvim/, editors-vscode.nix)
│   ├── games/                  # Gaming modules (steam, mangohud, complete set)
│   ├── homelab/                # Homelab core (homelab-api/, homelab-ui/, homelab-catalog/,
│   │                           #   homelab-resume-site/, homelab-failure-notifs,
│   │                           #   homelab-ssh-cert-renewer)
│   ├── identity/               # Identity (identity-kanidm/, identity-step-ca, identity-acme,
│   │                           #   identity-kanidm-client, identity-kanidm-posix)
│   ├── networking/             # Networking (networking-caddy, networking-technitium/,
│   │                           #   networking-radius/, networking-unpoller)
│   ├── observability/          # Observability (observability-{alloy,grafana,loki,
│   │                           #   prometheus,tempo})
│   ├── productivity/           # Productivity modules (rustical/ — CalDAV/CardDAV)
│   ├── provisioners/           # Provisioners (provisioners-technitium/,
│   │                           #   provisioners-client-cert/)
│   ├── shell/                  # Shell modules (zsh, starship, ssh incl. the openssh
│   │                           #   daemon module, complete set)
│   ├── system/                 # System modules (system-base, boot, networking
│   │                           #   (+forwarding/-dns-host), security, locale, fonts,
│   │                           #   podman, programs, cifs, audio)
│   ├── themes/                 # Themes (themes-catppuccin.nix)
│   └── users/                  # User accounts (users-human.nix: jacob/rae/admin
│                               #   aggregate; users-system.nix: service users,
│                               #   imported by their service modules)
├── home-configs/               # Home-manager configs per user/host
│   ├── jacob-nixos.nix
│   ├── jacob-augustus.nix
│   ├── jacob-cicero.nix
│   └── rae/                    # default.nix + complete/git/shell/sops.nix
└── system-configs/             # Per-host entry points (aedilis, augustus, cicero, mini,
                                #   nixos, praeconinus)
    └── <host>/                 # default.nix + hardware/filesystems/security/system/
                                #   programs.nix (flake-parts host-<host>-* modules,
                                #   imported by default.nix) + sops.nix (plain module;
                                #   users live in modules/users/; host-specific
                                #   secrets in secrets/). aedilis also has
                                #   technitium.nix; cicero also has observability/
```

### NixOS Package & Module Reference

Vendored nixpkgs trees provide browsable NixOS module source for determining available options.
They are NO LONGER submodules: shared reference clones pinned in `repos/reference-repos.json` are
symlinked into `repos/nixpkgs-*` — after a fresh clone/worktree run `reference-repos` (devshell) or
`bash scripts/reference-repos.sh` once, and every `./repos/nixpkgs-*/...` path below stays valid
through the symlink (docs/reference-repos.md). The heavyweight app repos (`openclaw`, `opencode`,
`t3code`, `astro`, `effect`, `kanidm`) use the same mechanism; the rest of `repos/` remains
submodules (`git submodule update --init` to populate):

| User says                                       | Resolves to                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------------- |
| NixOS module for `services.X` (stable 26.11)    | `./repos/nixpkgs-26.11/nixos/modules/services/...`                     |
| NixOS module for `services.X` (unstable/master) | `./repos/nixpkgs-unstable/nixos/modules/services/...`                  |
| Nix package derivation for X (stable)           | `./repos/nixpkgs-26.11/pkgs/by-name/<two-letter-prefix>/<name>/...`    |
| Nix package derivation for X (unstable)         | `./repos/nixpkgs-unstable/pkgs/by-name/<two-letter-prefix>/<name>/...` |
| home-manager module for `programs.X`            | `./repos/home-manager/modules/programs/<name>.nix`                     |

To find available NixOS service options, read the module source directly from the vendored repos:

- **Service modules:** `repos/nixpkgs-26.11/nixos/modules/services/<category>/<service>.nix`
- **Prometheus exporters:** `repos/nixpkgs-26.11/nixos/modules/services/monitoring/prometheus/exporters/<name>.nix`
- **Package derivations:** `repos/nixpkgs-26.11/pkgs/by-name/<prefix>/<name>/package.nix`
- **home-manager modules:** `repos/home-manager/modules/programs/<name>.nix` (submodule pinned
  to the flake's home-manager input rev; prefer it over reading
  `/nix/store/*-home-manager-source`)

When options differ between branches, prefer the branch matching the host's nixpkgs input:

- Augustus, cicero, praeconinus, nixos → `nixpkgs` (nixos-26.11)
- Packages from `pkgs-unstable` overlay → `nixpkgs-unstable`

Never edit or reformat anything under `./repos/` (read-only vendored source — submodules plus the
reference clones). For the submodule / reference-clone update workflows — including pinning
app submodules to the tag nixpkgs 26.11 actually builds — see the `effect-services` skill →
"Keeping Vendored Submodules Up To Date".

### Vendored App Source — Prefer Over Web Docs

`./repos/` also vendors **upstream application source**, pinned to exact upstream versions (the
tag nixpkgs builds; for `astro`/`effect`, the workspace npm pins).
The six heavyweight app trees (`openclaw`, `opencode`, `t3code`, `astro`, `effect`, `kanidm`) are
shared **reference clones** symlinked into `repos/<name>` (run `reference-repos` once per fresh
clone/worktree — docs/reference-repos.md); every `./repos/...` path in the table below stays valid
through the symlinks. When investigating how vendored software actually behaves (CLI flags, API
semantics, validation logic, error paths), **read the source** instead of looking up web
documentation — docs frequently describe a different version than the one deployed, and sometimes
lie outright. Fall back to web docs only for upstreams not vendored here or for tutorial-style
material, and corroborate against the pinned tag's source before trusting them.

**UPSTREAM INSTRUCTION FILES — owner directive (2026-12-19).** Some vendored trees ship their own
agent-instruction file that conflicts with this one. `repos/kanidm/AGENTS.md` says: do not modify
the codebase, **do not use it as reference**, and that upstream "does not condone the use of
LLMs/AI whatsoever" (followed by a canary string meant to detect AI readers). **Owner decision:**
agents MAY read `repos/kanidm` **read-only** to debug OUR OWN infrastructure — we depend on
Kanidm operationally, and reading a dependency's source to diagnose our config is ordinary
engineering — and MUST NOT modify anything under `repos/` (already repo policy). **Do NOT patch,
strip, or otherwise work around the upstream file** (the owner considered and rejected this): it
lives in a shared reference clone pinned to an upstream rev, so a local edit would corrupt the
mirror every worktree trusts, would have to be re-applied on every pin bump, and would conceal the
request from the audience it addresses. This directive is recorded HERE rather than by editing
theirs. When you rely on kanidm source, say so in your report and note the upstream policy, so the
owner can see the dependency being exercised. Before reading any OTHER vendored tree for the first
time, check it for an `AGENTS.md` / `CLAUDE.md` / `.cursorrules` and surface a conflict the same way
instead of silently proceeding — verified absent in `repos/step-ca`, `repos/step-cli` and
`repos/crypto` as of 2026-12-19.

| Question about                                                                                                                        | Resolves to                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| step-ca server behavior (provisioners, ACME challenges, attestation, policy, renew)                                                   | `./repos/step-ca/` (smallstep/certificates, tag `v0.30.2` = nixpkgs-26.11)                                                              |
| step CLI behavior (flags, issuance/renewal flows, KMS/attestation handling)                                                           | `./repos/step-cli/` (smallstep/cli, tag `v0.31.0` = nixpkgs-26.11)                                                                      |
| go.step.sm/crypto (KMS drivers, YubiKey PIV, pemutil, x509util)                                                                       | `./repos/crypto/` (tag `v0.91.0` = step-cli's go.mod pin; step-ca v0.30.2 pins v0.77.1)                                                 |
| Kanidm server/CLI behavior (⚠ upstream ships an instruction file forbidding reference use — see the owner directive above this table) | `./repos/kanidm/` (tag `v1.12.4` = nixpkgs-26.11's `_1_12` package)                                                                     |
| puppeteer / headless chrome printing (`page.pdf`, launch args, `waitForSelector`)                                                     | `./repos/puppeteer/` (tag `puppeteer-core-v25.16.0` = the npm pin in homelab-services-node)                                             |
| Technitium DNS behavior                                                                                                               | `./repos/technitium-dnsserver/`                                                                                                         |
| OpenClaw behavior (gateway, Control UI, MCP, config schema, build stamps)                                                             | `./repos/openclaw/` (openclaw/openclaw, tag `v2026.10.5` = nixpkgs-unstable pin)                                                        |
| OpenCode behavior (client/server split, `service` mode, registration, HTTP API)                                                       | `./repos/opencode/` (anomalyco/opencode, tag `v2.6.7` = pkgs-unstable pin)                                                              |
| sops-nix behavior (`sopsFile` per secret, templates/placeholders, eval-time validation)                                               | `./repos/sops-nix/` (Mic92/sops-nix, rev = the `sops-nix` pin in `flake.lock`)                                                          |
| SecretSpec behavior (providers, extends/scopes, export, generation, sops/1Password)                                                   | `./repos/secretspec/` (cachix/secretspec, tag `v0.22.0` = pkgs-unstable pin)                                                            |
| open-resume.com PDF parsing (section-title detection, feature scoring, bold heuristics)                                               | `./repos/open-resume/` (xitanggg/open-resume, pinned at `main`; parser in `src/app/lib/parse-resume-from-pdf/`)                         |
| typst.ts node compiler behavior (`NodeCompiler`, universe-package resolution, fonts, PDF export, diagnostics)                         | `./repos/typst.ts/` (Myriad-Dreamin/typst.ts, tag `v0.7.0` = the `@myriaddreamin/typst-ts-node-compiler` npm pin)                       |
| oidc-client-ts behavior (signinSilent/refresh-token rotation, UserManager events, storage)                                            | `./repos/oidc-client-ts/` (authts/oidc-client-ts, tag `v3.5.0` = the npm pin in shared)                                                 |
| rustical behavior (CalDAV/CardDAV, OIDC login + `require_group`, app tokens, figment config/env layering)                             | `./repos/rustical/` (lennart-k/rustical, tag `v0.20.3` = nixpkgs-unstable pin)                                                          |
| T3 Code behavior (t3 server CLI, provider adapters incl. OpenCode, pairing/remote access, managed policy)                             | `./repos/t3code/` (pingdotgg/t3code, tag `v0.1.17` = nixpkgs-unstable pin; user docs in `docs/user/`)                                   |
| UniFi MCP server behavior (tools, READ_ONLY/policy gates, confirm system, config env, console targeting)                              | `./repos/unifi-mcp/` (sirkirby/unifi-mcp, rev `8c3cca18bf` = main 2026-12-14; `apps/network` + `apps/protect` are the deployed servers) |

If a needed upstream is not vendored yet, add it as a submodule — or, for giant trees
(nixpkgs-class or heavyweight apps), a reference-clone entry in `repos/reference-repos.json`
(see the `effect-services` skill → "Adding a New Vendored Submodule") — pinned to the tag
nixpkgs builds, rather than relying on web lookups.

### Hosts

| Name        | Role                                                                              |
| ----------- | --------------------------------------------------------------------------------- |
| augustus    | Primary server; runs homelab-api, homelab-ui, IDM (Kanidm), failure notifications |
| nixos       | Primary workstation                                                               |
| praeconinus | Public-facing server; hosts a restricted version of homelab-api/ui                |
| cicero      | Exclusively hosts the certificate authority (step-ca)                             |
| mini        | Mac Mini (nix-darwin); currently only hosts Jellyfin                              |

## Validation

Full details in the `validation` skill. Summary:

**CRITICAL:** Nix flakes evaluate against the **git tree**, not the working directory.
`git add` any newly created `.nix` files before running `nix eval` / `nix build` /
`nix flake check` — otherwise they are invisible to flake evaluation. If a Nix evaluation
reports a "missing attribute / file" for something that exists on disk, check `git status`
before re-editing.

**Formatting is automatic.** The opencode harness formats every file it writes or edits —
dprint for TS/JS/JSON/Markdown/TOML/CSS/HTML/YAML/Astro, pinned nixfmt for `.nix`
(`nix-config/home-configs/jacob-nixos.nix` → `programs.opencode.settings.formatter`).
Do not run formatters manually. Bulk/non-harness fallback: `fmt [paths]` (devshell) and
`nix run .#nixfmt -- <file>` — never against `repos/`.
The harness only formats files it edits itself — shell-generated output (e.g. TypeDoc docs;
`scripts/typedoc-versioned.mjs` self-formats) bypasses it, and `--no-verify` commits skip the
hook's repo-wide `fmt .`. The `formatting` check below catches anything that slipped through.

Run from the repo root after making changes:

```sh
yarn lint --fix
yarn lint
yarn typecheck
yarn test
nix build .#checks.x86_64-linux.shellcheck    # ShellCheck gate for shell scripts
nix build .#checks.x86_64-linux.formatting    # repo-wide dprint gate (catches unformatted --no-verify commits)
```

e2e tests (`homelab-e2e-tests`): use the devshell `e2e` command (wraps `scripts/e2e.sh`) —
it bootstraps the machine-local fixtures (`scripts/stage-e2e-secrets.mjs`), builds the
rolldown bundle, starts its own server on :54328, runs the suite, and kills the server
afterwards. Fixture secrets are generated fresh per run by secretspec (repo-root
`secretspec.toml`, profile `e2e`, null provider = nothing stored); the devshell
`seed-secrets` command stages the same fixtures under the `development` profile for watch
commands (`yarn workspace homelab-server dev`). CI (deliberately no Nix) falls back to the
staging script's self-generation. Args pass through to vitest as test-file filters
(`e2e src/resume` runs just the resume tests; no args = full suite). Server logs land in
`.e2e-log-dump.txt`. Do NOT hand-roll backend servers for e2e. The live resume-print
success test only runs where `CHROME_EXECUTABLE` is set (devshell provides it; CI skips it).
To target a specific package or test: `yarn workspace <package-name> <command> <args>`
(do NOT use `--` to separate args).

## Harness (opencode)

Global opencode config lives in home-manager: `nix-config/home-configs/jacob-nixos.nix` →
`programs.opencode` (V2 schema; opencode from `pkgs-unstable`; theme via `cli.json`).
Permission policy (ordered rules, last match wins):

- `edit` allowed in the project; external directories ask (permissions.nix declares NO
  `~/git/*` exception — a doc claim here predated the code and was corrected 2026-12-11;
  adding the rule is an owner decision, not a doc fix)
- `shell` asks by default; the allowlist covers read-only inspection, `cp`/`mv`/`mkdir`/
  `touch`/`ln`, git inspection + `git add` + `git commit --no-verify` + the worktree/sync
  plumbing `git switch -c`, `git merge --ff-only`, and `git worktree` (detached throwaway
  checkouts; destructive flag forms — `worktree remove --force`/`-f`,
  `switch -c … --discard-changes`/`--force`/`-f` — are re-gated to ask), read-only `gh`
  (`pr view`/`pr diff`/`pr list`/`pr checks`/`repo view`/`run view`/`run list`), and
  nix/yarn/dprint tooling
- `sops`/`sudo` shell commands are denied; `webfetch` asks; plain `git commit`/`git push`, the
  `gh` writes (`pr create`/`pr merge`/`pr review`), `rm`, and anything else not allowlisted asks

**REALITY UNDER T3 (audit 2026-12-11, `docs/permission-gates.md`):** every T3 thread runs
runtimeMode "full-access", whose adapter injects a session rule `{action:"*",resource:"*",
effect:"allow"}` AFTER these config rules — and opencode evaluates with `findLast` (last match
wins), so under T3 the wildcard outvotes the entire list above, **including the sops/sudo
denies**. The config rules above govern PLAIN opencode sessions only. The mode-independent
enforcement layer is the HM-deployed **`homelab-permission-gate` plugin**
(`nix-config/modules/ai/ai-opencode/permission-gate.nix`): its `permission.evaluate` hook fires
after ALL rule layers.

**⚠ OWNER DIRECTIVE 2026-12-22 — the ask lane was NARROWED. Read everything below as
CLASSIFICATION, not as what asks.** The hook now escalates ONLY the names in the exported
`RESERVED_ASK_REASONS` set; every other classification is AUTO-ALLOWED at the boundary. The
matcher itself is unchanged — it still classifies all ~74 lanes exactly as described — so the
enumeration below remains an accurate map of _what the matcher notices_, but most of it no longer
produces a card. For the current reserved list, the measurement evidence behind each entry, and
the tradeoffs explicitly accepted, see **`docs/permission-gates.md` §6c**. Two of those tradeoffs
are worth stating here because they contradict text further down: `write-path-relative` is now
ALLOWED (reversing round-10 DIRECTION 24, because the lane fires on every relative-path write and
reserving it would have defeated the directive), and unattended contexts — workers, delegates,
scheduled tasks, where an escalated ask used to become a deny — now have every auto-allowed lane
available to them. Still escalating: the capability lanes (`self-protect`, `secrets-write`/
`secrets-file`, `nix-conf-write`, `nix-build-hook`, `deploy`, `host-rebuild`, `remote-build`,
`package-publish`, `executor-assignment`), the execution-opacity lanes that could otherwise smuggle
a reserved verb (`git-rebase-exec`, `git-bisect-run`, `git-submodule-foreach`, `ssh-exec-option`,
`rsync-executor`, `write-verb-exec-flag`, `source-script`, `eval-payload-unprovable`,
`unprovable-command`, …), and the unsafe push shapes (`git-push` bare/`main`/force/tags/
`send-pack`/`http-push`, `agent-git-publish`). The DENY lane is unchanged. **Historical text
follows.**

Formerly — **ASK**: `git push` EXCEPT a
refspec-scoped push to a provably non-default branch (owner directive 2026-12-14: explicit
refspec whose every destination is a non-default branch → FLUID; bare `git push`, `HEAD`,
`main`/`master` destinations, force/deletion/tags/`--all`/`--mirror`/`--prune`, unknown flags
stay ASK; the plumbing spellings `send-pack`/`http-push` stay ASK unconditionally), `agent-git push` (same refspec rule), every
non-zero-bypass `gh pr merge` shape (bare/`--admin`/`--squash`/`--rebase`/`--auto` — only
`--merge` with no bypass flag is FLUID, directive 2026-12-14b), `git reset` (ANY form — another agent's git
process), `git branch -f/-D`, `git checkout -B` / `git switch -C`, `git update-ref` /
`symbolic-ref`, `git worktree remove`, git config injection (`-c` is ALLOWLIST-gated: only
user.name/user.email/commit.gpgsign/gpg.format pass — `alias.*`, include.path, core.fsmonitor,
core.sshCommand, diff.external et al. ask; `git config` WRITE forms ask; `--config-env`,
`GIT_CONFIG_*` env ask; `--exec-path[=DIR]` asks — external-subcommand hijack), `gh` (READ-MAP
gated: known read-only subcommand/verb pairs fluid, every other verb AND every unknown
subcommand ask — `gh alias set`+`gh zz` was a proven deny-lane; after `-R/--repo` global-flag
stripping; round 7 R1 overturn: `gh repo clone` asks again — clone executes repo hooks and
forwards post-`--` flags into git clone unexamined), `rm` (UNLESS **every resource in the event** is a scoped rm whose path arguments
AND redirect targets PROVABLY sit under the sanctioned dirs `/tmp`, `/var/tmp`, the agent
worktree dirs, or the repo checkouts — the one sanctioned auto-allow; fail-closed:
expansions/globs, inexact escapes, symlink components, checkout roots, worktree umbrellas and
the bases themselves always ask; owner decision 2026-12-11b), ANY write-redirect target
outside sinks/sanctioned dirs on ANY otherwise-fluid command (`cat x > ~/.bashrc` → ask;
redirect-target containment), EXECUTOR ASSIGNMENTS (round-5 A5 + round-6 M1/M4 state-executor
list — CLOSED CANON since round 8, extended rounds 9-11 (full gate/benign/residual rulings in the runbook ENV-CANON
table — round-10 D2 tail: `VIMINIT`/`EXINIT`, `JAVA_TOOL_OPTIONS`/`_JAVA_OPTIONS`/`JDK_JAVA_OPTIONS`, `GEM_HOME`/`GEM_PATH`, `YARN_RC_FILENAME`, `CMAKE_PROJECT_INCLUDE`(+`_BEFORE`)/`CTEST_PROJECT_INCLUDE`; `CARGO_BUILD_RUSTFLAGS` via `*RUSTFLAGS`; round-11 completeness sweep (98 names, every one ruled): the `*OPTS` suffix family (`MAVEN_OPTS`/`GRADLE_OPTS`/`SBT_OPTS`/`LEIN_JVM_OPTS`/…), `CLASSPATH`, `PERL5DB`, `PYTHONUSERBASE`, `GNUPGHOME`, `BUNDLE_GEMFILE`, `GOMODCACHE`, `CARGO_HOME`, `NIX_CONFIG`/`NIX_PATH`/`NIX_PROFILES`, `LD_ORIGIN_PATH`, `SED`, `RUSTDOCFLAGS`, `SSH_ASKPASS_REQUIRE`) — ask even for PLAIN-SCALAR values: `PATH` (command-name hijack, execution-proven),
`LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`, `PYTHONPATH`, `PERL5LIB`, `RUBYLIB`, `TCLLIBPATH`, `BASH_ENV`,
`ENV`, `NODE_OPTIONS`, `PYTHONSTARTUP`, `PERL5OPT`, `RUBYOPT`, `SSH_ASKPASS`, `SSH_AUTH_SOCK`
(round 7: fake-agent socket mediates every key op + touch-gated signature), `SUDO_ASKPASS`,
`GPG_AGENT_INFO`, `OPENER`, `CDPATH`, `PROMPT_COMMAND`, `SHELL`, `HOME`,
`XDG_CONFIG_HOME`, `XDG_CONFIG_DIRS` (M1: `HOME=/tmp/evil git p` ran a planted `~/.gitconfig`
alias — execution-proven), `GIT_TEMPLATE_DIR`, `GIT_SSH_COMMAND`/`GIT_SSH`/`GIT_EXTERNAL_DIFF`/
`GIT_PAGER`/`GIT_EDITOR`/`GIT_SEQUENCE_EDITOR`/`GIT_ASKPASS`/`GIT_EXEC_PATH`/
`GIT_PROXY_COMMAND`/`GIT_ALLOW_PROTOCOL`/`GIT_PROTOCOL_FROM_USER` (round 7: re-enable the
`ext::` transport, which runs a program)/`GIT_CONFIG*`, the round-8 execution-proven additions
`MANPAGER`/`MANOPT`/`LESSOPEN`/`LESSCLOSE`/`RSYNC_RSH`/`NIX_SSHOPTS` (the `*PAGER` suffix regex
no longer requires an underscore — MANPAGER missed while PAGER matched: a half-closed family),
plus `SSH_CONFIG`/`SSH_CONFIG_HOME` (OpenSSH ≥9.8 `-F` twins), `NIX_REMOTE`/`NIX_BUILD_HOOK`/
`NIX_CONF_DIR`/`NIX_USER_CONF_FILES`, `RSYNC_PATH`, `SVN_SSH`, `JAVA_HOME`/`GOROOT`, the
build-tool canon (`CC`/`CXX`/`LD`/`FC`/`PC`/`AR`/`AS`/`NM`/`RANLIB`/`STRIP`/`OBJCOPY`/
`OBJDUMP`/`READELF`, `_`-prefixed CC/CXX/LD, `*LINKER`, `RUSTC`), `npm_config_*`, and any
`*EDITOR`/`*PAGER`/`*VISUAL`/`*BROWSER`/`*RSH` (ANY alphanumeric prefix; bare forms included —
`BROWSER` round 7: git help/web--browse launches it); PLUS any assignment
with a non-plain-scalar value — spaces, `$`, backtick, backslash, leading `~`; non-executor
bare scalars like `A=1 git status` stay fluid; declaration forms `export`/`declare -x`/
`typeset`/`readonly`/`local` classify the same WHENEVER visible, and `set -a`/`-o allexport`
ask), SHELL-STATE BUILTINS (`hash -p` command-name hijack, `enable -f` dlopen, `source FILE`/
`. FILE` — ask; `trap '<payload>' <sig…>` word-scanned like eval — deny words DENY, else ask
(EXIT/DEBUG/ERR deferred execution, round 6 BL3; list/remove/disable fluid); documented
asymmetry: `bash FILE` stays residual, neither parses contents),
git EXEC-CAPABLE FLAGS with any verb (`--template[=]`, `--upload-pack`/clone `-u`,
`--receive-pack`, `--trailer-command`, `ext::` transport URLs, filter-branch filters,
`rebase -x/--exec`, `bisect run`, `submodule foreach
<cmd>` (payload-scanned), `submodule--helper` (ANY form — the plumbing foreach itself calls,
sh -c's a payload per submodule, round 7 BLOCKER 2), `tag -f/-d` (history-mutating, round 6 M3) → ask),
PACKAGE-RUNNER payloads
(`npx`/`corepack`/`bunx`/`pnpx` absorbed as precommands; `npm exec/x`, `yarn dlx/exec`,
`pnpm dlx/exec/x`, `bun x` re-classify the payload; `--node-arg` payload flags fail closed —
`npx sudo -i` DENIES, `npx npm publish`
asks), `deploy`/`morph`/`deploy.sh`/`manual-release.sh`/`nix run <ANY-ref>#deploy*|
#remote-build*` (+ unknown `nix` flags and local/unknown `nix run` ref shapes ask; remote
non-deploy refs stay residual BUT attr/argv deny words DENY; `--build-hook[=]` and
`nix profile` mutations ask — round 9 B2: the FULL verb set add/install/remove/upgrade/
rollback/wipe-history, `install` being the deprecated alias — plus the whole `nix-env`
mutation lane `-iA`/`-e`/`-u`/`--rollback`/`--switch-profile`/…, queries fluid), `npm|yarn|pnpm|cargo publish`, `nixos-rebuild … switch|test|boot|--rollback`,
`darwin-rebuild`, `home-manager switch|activate|rollback`/`init … --switch` + `sd-switch` + `hm switch|rollback` (round 8 B4 + round 9: HM switch
reconfigures the machine INCLUDING the permission-gate plugin — activation coherence;
build/generations fluid), `remote-build-*`, `systemctl` ANY-unit mutation verbs
(start/stop/restart/reload/kill/enable/disable/mask/unmask/isolate/… — round 8 S5-S8;
reads status/`list-*`/show/`is-*` fluid; t3code keeps its pinned class), `ssh`/`sftp`/`sshfs` to
fleet hosts (+ ssh-family `-o ProxyCommand`/`LocalCommand`/`PermitLocalCommand`/
`KnownHostsCommand`/`Include` ask REGARDLESS of host — local exec / config indirection, rounds
6 BL4 + 7 BL3; `ssh`/`scp`/`sftp`/`sshfs` `-F <configfile>`, `ssh -I <pkcs11.so>`, `scp`/`sftp`/`sshfs`
`-S <program>`/`-o ProxyCommand`, `rsync -e/--rsh/--rsync-path` (separated, attached `-e/path`, clustered `-ave`
— regex+doc realigned round 7) ask regardless of host/target — each names an executor or an
unprovable config file; `scp`/`rsync`/`sftp`/`sshfs` fleet-host specs ask), the ROUND-8
FLEET-DESTINATION CROSS-CUT (B1 — fleet reach is about DESTINATIONS, not command words:
fleet hosts in `ssh://`/`ssh-ng://`/`git+ssh://`/`sftp://` URLs ask in ANY tool — `git fetch
ssh://augustus/…` RAN git-upload-pack ON the host — incl. flag-attached `--remote=`/`--store=`/
`--to=` forms; `[user@]fleet:path` specs ask for git/nix-copy-closure; `systemctl`/`journalctl`/
`machinectl`/`busctl` et al. `-H`/`-M`/`--host[=]`/`--machine[=]` `<fleet>` ask;
`NIX_REMOTE`/`NIX_SSHOPTS` are executor-env gated; curl/wget to fleet hosts NOT gated —
documented judgment: HTTP APIs are service-authenticated, ssh transport is shell), `webfetch`, edits to `nix-config/**/secrets/**` + `.sops.yaml` + `~/.config/sops*`
(rounds 7-10: on EVERY write surface — the WRITE-VERB CANON `cp`/`mv`/`install`/`tee`/`dd of=`/
`sed -i`/`truncate`/`ln`/`unlink`/`shred`/`rmdir`/`patch`/`chmod`/`chown`/`touch`/`mkdir`/
`rsync`/`scp`/`tar`/`zip`/
`unzip`/compressors with ANY secrets path argument asks (`secrets-write`), plus `rm` and
write-redirects even inside a sanctioned repo checkout; round 9 B1: matching is
SEGMENT-ROBUST — a path segment exactly `secrets` asks with any prefix or none (`cp /tmp/x
secrets/nixos.yaml` from a secrets-adjacent workdir was the ordinary-idiom hole); round 11:
flag values are resolved by a PER-VERB VALUE-FLAG TABLE — every value-taking flag in
separated/attached-short/cluster/`=` spellings, values classified path-write (scanned +
direction 24) / path-read (residual) / NON-path (mode/owner/date/suffix/script — never a
path) / executor, and positional mode/owner/attr/script slots resolved BY SHAPE (round-10's
`=`-only split skipped `-t<dir>`/`-e's/…/'` attachments and misaligned the skip slot —
R12 BLOCKER-1/2/3, fixed); round 10 DIRECTION 24: a RELATIVE (or
`~`-leading) path argument of the direct file-mutators ASKS (`write-path-relative`) — the event
carries NO cwd: deployed v2.4.1 strips plain cd/pushd/popd into an invisible "directories"
channel, so `cd …/secrets && cp /tmp/f n.yaml` arrives as the BARE relative write and gates at
the write step (the round-9 cd-tracking code stays GUARDED for spellings where a cd resource
does arrive — harness, command-delivered cd, future runtimes; round-11 MINOR-3: even
`builtin cd` is re-routed to the directories channel on the deployed runtime); unresolvable
expansions in canon path args ask (`write-path-unprovable`); round 11 MAJOR-1: `chgrp`/
`setfacl`/`chattr`/`mkfifo`/`mknod` join the canon + direction 24; the write-destination
FLAGS of read-allowlisted tools gate (`sort -o/--output`, `tree -o`, `find -fprint*`/`-fls`,
`nix build -o/--out-link` + dashed `nix-build` — protected paths, expansions AND relative
values; round 12 FINDING-1: the nix write set is EXHAUSTIVE from the real --help — `--profile`,
`--output-lock-file`, `--add-root`, `--store`/`--eval-store` join `-o/--out-link` across
`nix build`/`nix flake lock|update`/`nix-build`, and the nix lane FAILS CLOSED on unlisted
flags — `nix-unknown-flag`; exhaustiveness pinned by checked-in --help-diff expectation tests,
not the self-referential axis; round 13 FINDING-R13B: fail-closed is only as good as the
CONSUME ARITY — `nix --option name value` is a TWO-arg global and consuming it as one desynced
every walk past the subcommand (deploy gate + deny word defeated); NIX_GLOBAL_TWO_VALUE_OPTS +
the `v2` kind + the exported VALUE_KIND_ARITY + a checked-in real-nix/help ARITY ORACLE test +
reverse-mutation proofs close the presence-vs-arity blind spot; `--option <setting>` asks for
ALL FIVE nix.conf program-naming settings — build-hook/pre-build-hook/post-build-hook/
diff-hook/plugin-files — round 14 FINDING-R14A: the hook family runs as ROOT via the
trusted-users daemon, and root is OUTSIDE the conceded same-user residual — the first
root-escalation class, gated by setting NAME with per-entry mutation proofs; round 15
FINDING-R15B made the standing rule ENFORCEABLE: the family gate had been WIRED INTO TWO
VERBS below a spec early return, so `nix-store --realise <drv> --option post-build-hook`
(nix's own documented BUILD verb) executed the hook AS ROOT plugin-allowed — the gate now
runs FIRST, UNCONDITIONALLY, for EVERY verb (tabled/spec-less/unknown), pinned by a
STRUCTURAL placement test (a synthetic verb carrying ANY cross-cutting gate's trigger must
hit it), and a pair-only scan closes the quoted `-c` payload form (`bash -c '<root route>'`)
while the broader string-payload residual stays exactly as conceded; round 16
FINDING-R16A: that sweep was ARGV-SHAPED — nix also reads and FORWARDS the USER conf
(`~/.config/nix/nix.conf`, XDG_CONFIG_HOME), so a hook PLANTED IN THE FILE ran as ROOT on
any ambient-allowed `nix build` (live-proven; absolute spelling allowed while tilde asked —
inverted asymmetry); fixed at the FILE level: `nix-conf-write` (direction 33) gates any
write-canon/redirect/edit-write/payload targeting basename `nix.conf` or the `.config/nix`
tree — gate the PLANTING, the trigger stays fluid; doctrine: CAPABILITY-shaped sweeps
(every input a privileged program reads), not channel-shaped — NO root route remains
classified as residual); `find … -delete` asks unless every start point is absolute +
sanctioned +
non-protected/non-ancestor (`find-delete`); `mv` of a protected-tree ANCESTOR asks
(`protected-tree-move`);
tar/zip exec flags (`--to-command`, `--checkpoint-action`, `--use-compress-program`/`-I`,
`--unzip-command`) ask (`write-verb-exec-flag`) — round 11 adds `sort --compress-program`,
`install --strip-program`, `tar --rmt-command`/`--rsh-command`, `scp -D`; carve-outs
documented: VCS worktree ops on tracked files + VCS hygiene on UNTRACKED material
(`git clean/restore` — registered residual, round-11 MINOR-2), repo formatters, read verbs,
executor payloads (perl -pi/find -exec/xargs), the same-server API route
(`POST /api/session/:id/shell` emits NO permission events — registered bound, round-11
MAJOR-2)), the gate's OWN enforcement surface
(`self-protect`: the same write-verb canon targeting `~/.config/opencode/**` — deployed plugin
file, plugin dir/symlink, opencode.json — asks; round 9: the BASENAMES `opencode.json` and
`homelab-permission-gate.js` ask ANYWHERE (relative-cwd idiom `cp /tmp/x opencode.json`);
`kill`/`pkill`/`killall` naming
t3code/opencode/t3 asks (`enforcement-process`), expanding kill targets ask; BOUND:
mistake-filter for parsed direct spellings — `bash -c` payload tampering stays in the
conceded executor residual; /nix/store targets are root-owned+immutable backstop), ANY unprovable command
word OR decision-carrying argument (`$CMD`, `${x:-…}`, `{a,b}`, `git $A`, `ssh $H`,
`git fetch ssh://$H/x` (round 9: remote-verb URL/refspec expansions — `git-unprovable-remote`),
`nixos-rebuild $V` — never allow; `eval` and `-c`-style string payloads are word-scanned +
re-classified); **DENY**: `sops`, `sudo`/`sudoedit`/`pkexec`/`doas` (never downgraded —
detection covers every single-command spelling probed by SIXTEEN review-battery rounds —
**bounded by the documented residual set, not unlimited**: quotes/escapes/byte-exact ANSI-C,
the full precommand family incl. package runners with COMPLETE flag specs, clusters and
`env -S` payload splicing — out-of-spec flags and GNU-escape payloads fail closed (the
sanitized word-scan recovers `env -S '\_sudo …'` to DENY) — redirects (`&>`, `2>`,
leading/trailing), assignments, absolute paths; whole-word scan catches deny names inside
unprovable command words). Documented residuals (§3 of the runbook — a CLASS description with
examples, NOT an exhaustive enumeration, round 6 M3: the class is "any command that executes
another program/string the matcher does not parse"): **the BOUNDED
DECLARATION LANE (round 5 B1 — upstream, NOT plugin-fixable: parse.ts :224-225
`if (item.declaration) continue`, identical skip verified in the deployed v2.4.1 binary —
`export/declare/typeset/readonly/local/unset` statements and bare `VAR=value;` statements
never reach the hook, so `export GIT_SSH_COMMAND='sudo -i'; git fetch` is invisible;
mitigations + upstream issue draft at `docs/permission-gates-upstream-issue-draft.md`,
NOT posted — owner decides)**, `git rebase`
(owner-accepted), executor STRING payloads (`bash -c`, interpreters, `xargs`, `nix
develop/shell -c`, `bash|sh <script-file>` CONTENTS — basename-only classification,
`nix run <remote ref>` non-deploy attrs), arbitrary runner packages
(`npx cowsay` — like any ungated command name), ssh by IP/config-alias + remote exec, cron/at +
`systemd-run --user --scope <cmd>` (scheduler/unit wrappers), RENAMED/COPIED/SYMLINKED
executables (`cp git-push /tmp/mygit` — a non-`git-*` name is invisible to the matcher;
round-7 concession), interpreter MODE env vars (`PYTHONINSPECT=1 python3 x.py` — the bare
interpreter is already residual), config redirection (`git -C`/`--git-dir` load a target repo's config — kept fluid by design,
every setup vector gated), `git <alias>` against a pre-existing alias, and the scanner's
quote-blind `>` mangling (fail-closed ask). In unattended contexts an escalated ask becomes deny
(fail-closed). Runbook, canary suite, savedRules caveat: `docs/permission-gates.md`.

If an action is asked/denied, surface it to the user — do not try to route around it.

## Contacting the owner (Pushover)

The `notification` MCP server exposes one tool: **`notify`** (`severity` low|normal|high|emergency,
`title`, `message`, optional `tags`). It pages the owner's phone BEFORE a permission card can
surprise her — **use it, don't sit blocked.**

- **Before** attempting an ask-gated operation you can already predict, send `notify` FIRST with
  one line each: _what_ you are about to do, _why_, and _which confirmation card to expect_ — then
  attempt the gated command. The permission ask card remains the **authoritative gate**; the page
  only ensures she is looking at it.
- When **blocked** needing an owner decision (ambiguous instruction, missing secret, a plan that
  needs a choice), send `notify` with the question in one line, then ask in chat.
- **A PR needs owner approval:** when PR-Agent does not auto-approve a PR and the PR is otherwise
  ready to land, send `notify` with severity `normal`, naming the PR (URL) and the
  `PR Agent - Review` verdict/reason, then wait for her approval — do not let the PR sit
  silently blocked, and do not self-approve.
- Severity: `low` = informational, quiet (no sound) — do not use it for anything she must act on;
  `normal` = a decision is needed (the default); `high` = time-sensitive (bypasses quiet hours);
  `emergency` = **production-down class only** — repeats every 60s for up to an hour until
  acknowledged, so never use it for routine work.
- A failed send returns `auth_error` (credential problem — report it, do not retry) or
  `transport_error` (retry later). Either way the ask card still gates the action: proceed with the
  normal gated flow and say in chat that the page did not go out.
- Design, severity→priority table, credential rotation: `docs/notification-mcp.md`.

## Commits

When an agent makes a commit in this repo, it **must** use `--no-verify`:

```sh
git commit --no-verify -m "..."
```

- The husky pre-commit hook (lint-staged) stashes the working tree and runs heavy checks that
  misbehave in non-interactive agent shells; it can leave the tree in a bad state or get killed
  midway. Agents run the validation steps (above) themselves, so the hook is redundant.
- `--no-verify` is **not** a license to skip checks — run validation first, then commit.
- Do not disable or edit the husky hook itself; human commits still rely on it.
- Usual guardrails apply: only commit when asked, stage specific files, flag secret-bearing
  files. **Workers never run `git push`** (nor `gh pr create`/`gh pr merge`); the **Controller
  agent** pushes branches and merges PRs per the `controller-workflow` skill — direct pushes to
  `main` are gone, landing is PR-only (see Shared-repo git safety below).
- On the workstation, commits are **SSH-signed** (`gpg.format=ssh`) with the YubiKey
  5C Nano sk key (`commit.gpgsign=true`; PIN fed non-interactively via SSH_ASKPASS —
  see `docs/nano-yubikey-ssh-enrollment.md`). Signing needs the nano plugged in. If
  a commit fails with `ssh-keygen -Y sign failed`, surface it — do not silently work
  around it; the documented emergency escape is `git -c commit.gpgsign=false commit …`.
- **Agent commits are auto-tagged.** `.husky/prepare-commit-msg` appends `Agent-Tool` /
  `Agent-Session` / `Agent-Host` trailers whenever agent env vars are present — and it
  runs even under `--no-verify` (that flag only skips `pre-commit`/`commit-msg`). Agents
  SHOULD additionally include an `Agent-Model: <provider>/<model>` trailer in the commit
  message itself. The Controller verifies trailers when reviewing worker branches/PRs before
  merge and surfaces missing metadata. Never remove, edit around, or bypass the hook.
- **Headless agent git lane (when the owner is away).** `scripts/agent-git.sh` (devshell
  `agent-git <commit|push|pr|doctor>`) commits + pushes over a _second_ SSH lane as the
  dedicated GitHub **machine user `rae-hill-bot`**, signing with a 1Password-held ed25519 key
  streamed into a throwaway ssh-agent (SA token in sops; the private key never touches disk).
  **Commit author = the owner identity (`rae-hill <violet@rae-hill.dev>`)** so commits land on
  her contribution graph; **committer + SSH signer = `rae-hill-bot`** so GitHub verifies the
  signature against the bot's registered key. **PRs are created as the write bot** via
  `agent-git pr create …` (GH_TOKEN from the HM sops secret `github_pat_author`, a classic
  `public_repo` PAT owned by `rae-hill-bot`) — the PR author is the bot, not the owner account.
  The owner's nano lane is untouched and git transport stays SSH. `agent-git commit` is
  allowlisted; **`agent-git push` follows the same refspec rule as `git push`** (explicit
  non-default branch → fluid; bare/unprovable/default-branch → ask-gated `agent-git-publish`).
  Commits carry the real actor in the `Agent-*` trailers (§7). `agent-git approve` is disabled
  (see below). Runbook + threat model: `docs/agent-git-1password.md`.
- **PR workflow: agent → PR → wait for PR-Agent → respond → merge** (owner decision
  2026-12-29). `.github/workflows/pr-agent.yml` runs PR-Agent on every PR after CI completes;
  its gated auto-approval (`config.enable_auto_approval`) approves the reviewed commit as
  `github-actions[bot]` only when the computed verdict is `no_concerns_found` (CI green, head
  current with base, human authors, no sensitive paths/risky shapes, changed lines under the
  cap, whole PR reviewed). The Controller creates the PR (`agent-git pr create`), waits for
  the review, addresses any findings, pushes (`agent-git push`) and waits for the fresh
  review on the new head. If PR-Agent auto-approves, the Controller merges without owner
  action. **`agent-git approve` is disabled** — the code-creating agent must not approve its
  own PRs. If PR-Agent will NOT auto-approve (model verdict `needs_review` or
  `changes_required`, sensitive paths such as `.github/workflows/**` or `.pr_agent.toml`, CI
  failure, diff over the cap, or no verdict), the Controller MUST page the owner through the
  notification MCP `notify` tool (severity `normal`, PR URL + verdict/reason) and wait for
  her approval.

### Shared-repo git safety (multiple agents + worktrees)

Several agents work this repo concurrently from `~/.local/share/opencode/worktree/*`, and the
human works in the primary checkout. History loss has already happened twice (2026-11-22:
a debugging agent rewound `main` instead of diagnosing; then `fetch --unshallow
--update-head-ok` force-synced the checked-out `main` back to a stale `origin/main`). Rules:

- **`origin/main` is the source of truth** (flipped 2026-12; it used to be local `main`), and
  code enters `main` **ONLY via a GitHub pull request**, merged (merge-commit method) by a
  **Controller agent** — a top-level T3-level thread the owner talks to — after a delegated
  review passes (`.opencode/skills/controller-workflow/SKILL.md`). Local `main` is a **sync-only mirror**:
  `git fetch` + `git merge --ff-only origin/main`, run from the PRIMARY checkout only; never
  commit to it, never move its ref from a linked worktree. Rationale: the owner is setting up
  GitHub Actions CI/CD that deploys the fleet on merge to `main`; until that lands, deploys
  stay manual per the `deploying-hosts` skill (owner + Controller only).
- **Controllers work in their own worktree; workers never publish.** Every Controller works in
  its OWN git worktree (opencode `worktree_create` + session move, or T3 `workspaceStrategy`),
  never in the primary checkout — the owner works on `main` there unperturbed. Workers
  (opencode subagents / T3 delegates) either share the Controller's worktree when file sets are
  disjoint (the Controller integrates + commits) or get their own sub-worktree/branch from the
  Controller's HEAD for parallel or risky work; the Controller merges worker branches into its
  integration branch, so **one task = one branch = one PR**. Workers NEVER push, create/merge
  PRs, deploy, solicit secrets/sudo, or solicit an ask-prompt — they stop at finished
  edits/commits in their worktree and report back (files changed, key decisions, validation
  status).
- **Publish flow (Controller):** branch from fresh `origin/main`; validate the exact tree being
  published (`yarn lint`/`typecheck`/`test`, the shellcheck + formatting checks, `nix eval` of
  touched host/home configs); review `git log --oneline origin/main..HEAD` and the diff for
  plaintext secrets (encrypted sops `ENC[...]` yaml is fine); `agent-git push -u origin <branch>`;
  `agent-git pr create` (PRs are authored by `rae-hill-bot`, not the owner account); wait for
  PR-Agent's automated review on the PR and address any findings (a
  new push triggers a fresh review and invalidates the previous approval); never approve your
  own PR (`agent-git approve` is disabled) — PR-Agent's gated auto-approval supplies the
  approval when its conditions pass; otherwise send the owner a notification via the
  notification MCP (`notify`, severity `normal`) with the PR URL + `PR Agent - Review`
  verdict/reason and wait for her approval;
  `gh pr merge --merge` (Controller-executed, ask-gated — merge-commit method per owner
  decision 2026-12-11, `docs/triage/README.md` item 10); then sync local `main` ff-only. The human
  gates on a publish — REAL inventory (2026-12-11 audit; plain opencode ask-prompts alone were
  overridden under T3 full-access, `docs/permission-gates.md`): **(i)** the
  **permission-gate plugin** ask card on **default-branch** `git push` / every non-zero-bypass
  merge shape (the plugin hook is the enforcement layer that actually emits it under T3).
  **Owner directives 2026-12-14 / 2026-12-14b** moved two zero-bypass lanes to FLUID:
  refspec-scoped pushes to a provably non-default branch, and `gh pr merge --merge` (no
  `--admin`/`--squash`/`--rebase`); `agent-git approve` is disabled (approvals come from
  PR-Agent or the owner) — so the card is no longer the gate on the routine
  branch-push/zero-bypass-merge path; the **RESERVED-HUMAN** classes
  (bypass spellings incl. `--admin`, direct `main` pushes, force/delete/tags, bare unprovable
  pushes, deploys, secrets, self-protect, nix.conf/root routes, systemctl, sudo/sops, webfetch)
  still card or DENY — `docs/permission-gates.md` §6b; **(ii)** the GitHub **ruleset** on `main`
  (`required_signatures` + required approval leg — the ENFORCEMENT leg for the zero-bypass merge
  lane now that its card is fluid; PR-Agent gated auto-approval supplies the approval, or the
  owner approves manually when PR-Agent cannot, above); **(iii)** the **YubiKey touch** for the SSH git
  transport on cold windows ONLY (`origin` is `git@github.com:…`; `gh config git_protocol`
  is `ssh` since 2026-12-11 — a cold-window `git push` needs the owner's touch on the nano to
  warm the 15-minute ControlMaster window, `docs/nano-yubikey-ssh-enrollment.md`; the `gh` API
  lane — PR merges — has **no** touch); **(iv)** `request_secret` for sudo/deploys. HTTPS + PAT
  is at most a documented owner-authorized
  fallback — never switch credentials silently. Merge commits are the STANDARD: GitHub's
  rebase-and-merge regenerates commits server-side and cannot re-sign them (incompatible with
  the `required_signatures` ruleset), while a merge commit lands PR commits untouched — SHAs,
  SSH signatures and `Agent-*` trailers intact. Never squash (destroys the trailers; disabled
  server-side), never force-push.
- **Branch currency: never rebase a published branch to chase `origin/main` — merge instead.**
  _Changed 2026-12-23. It used to say: "Before publishing, rebase active Controller/worker
  branches onto the current `origin/main` … keep your worktree rebased as `origin/main` moves."_
  That instruction contradicted the merge-commit rule directly above it: `git rebase` rewrites
  every replayed commit, a rewritten commit carries no signature unless it is **re-signed**, and
  `required_signatures` demands a verified signature on every commit a PR introduces. Following
  the old text literally therefore produced exactly the commit class the ruleset rejects.
  - **Measured 2026-12-23** (scratch clones under `/tmp/opencode`, SSH signing, `%G?` before →
    after): with `commit.gpgsign=false`, a rebased commit drops `U` (good signature) → `N`
    (unsigned). With `commit.gpgsign=true` and a working signer, rebase **re-signs** the replay
    (new SHA, signature valid — and silently under whichever key is configured, so a different
    key re-signs it under a different identity). With this repo's actual config
    (`commit.gpgsign=true`, nano signing key unusable from an agent shell) the rebase **aborts
    mid-flight**: `Couldn't sign message: invalid format?`, exit 1, `HEAD` detached,
    "Could not apply …" — strictly worse than silent loss, because it leaves a broken worktree.
  - **Ground truth from the live ruleset** (`gh api repos/rae-hill/homelab/rulesets/28405778`,
    2026-12-23): `required_signatures` ON; `pull_request` ON with
    `allowed_merge_methods: ["merge"]`, `required_approving_review_count: 1`,
    `require_last_push_approval: true`; `required_status_checks` ON with
    **`strict_required_status_checks_policy: false`** — i.e. GitHub does **not** require a branch
    to be up to date with `main` before merging. There is no server-side reason to rebase, and a
    signature reason not to.
  - **The incident that forced this (2026-12-23):** five PRs (#54–#58) merged with **no rebase**
    at all. Three of them (#54, #55, #58) rested on a base that had measurably moved before the
    merge — for #58 that meant a stale base through two intervening merges; #56 and #57 were cut
    at the then-current tip. All five landed cleanly from `MERGEABLE`, and every commit carries
    GitHub's `verified: true`, because the merge-commit method lands the original signed commits
    untouched. The ad-hoc resolution worked five times; this bullet records it as policy instead
    of leaving it as folklore for the next agent to rediscover.
  - **Sanctioned alternatives, in preference order:**
    1. **Branch from current `origin/main` at the start** — the default. `git fetch`, then
       `git switch -c <branch> origin/main`; no rebase is ever needed. Best for work that fits
       in one sitting. `main` advancing during the work is **not by itself** a reason to act —
       see 3.
    2. **`git merge origin/main` INTO the branch** when it must genuinely absorb new `main` (a
       real conflict, or a dependency on something just landed). Preserves the original commits
       and their signatures and adds a merge commit **that must itself be signed** — GitHub
       checks every commit the PR introduces, including a locally created merge commit. The
       agent-git lane can sign it: `git merge --no-commit --no-ff origin/main` then
       `agent-git commit --no-edit` (verified 2026-12-23: two parents, original commit SHA
       unchanged, one signature block, `%G?`=`U`). Costs one merge commit and a second-parent
       history; rewrites nothing.
    3. **Accept the stale base** when there is no file overlap and GitHub reports the PR
       `MERGEABLE` — the merge-commit method lands the original signed commits and GitHub
       creates and signs the merge commit itself (committer `GitHub <noreply@github.com>`,
       `verified: true` on every one of the #54–#58 merges, API-read 2026-12-23). This is what
       worked five times on 2026-12-23. Costs: review against a
       slightly older `main`, and required checks ran on a tree that is not the exact post-merge
       tree (`strict_required_status_checks_policy: false` is what permits this). Do **not** use
       it when the diff overlaps files another in-flight PR touches — overlap is what turns a
       stale base into a real conflict; confirm with
       `gh pr view <n> --json mergeable,mergeStateStatus` plus the file lists.
       _Server-side variant:_ the repo has `allow_update_branch: true`, and GitHub's
       "Update branch" (`PUT /pulls/<n>/update-branch`, exposed as the `update_pull_request_branch`
       MCP tool, `docs/github-mcp.md`) **merges** the base into the PR branch — it does not rebase,
       so the original commits survive. Headless (API lane, no YubiKey touch). **Unverified
       2026-12-23:** whether GitHub signs the merge commit it creates this way, and therefore
       whether it satisfies `required_signatures`. Check the PR's commit list for Verified badges
       before relying on it; option 2 is the verified-by-measurement path.
    4. **Rebase and re-sign** — only when a rewritten series is genuinely required. There is
       **no lane for it** (`scripts/agent-git.sh` has no rebase or re-sign verb, verified
       2026-12-23), so it means rebasing with a working signer and force-pushing the PR branch,
       which this file already gates behind the owner's explicit OK (`--force-with-lease`, a PR
       branch nobody else has checked out). A last resort, never a routine step.
  - **Scope and what still stands.** The prohibition is about **published** branches: rebasing
    commits that were never pushed or reviewed is fine — in this repo they are re-signed on
    replay by `commit.gpgsign=true` (if the signer is unusable the rebase aborts instead of
    silently producing unsigned commits, per the measurement above).
    A stale base is still a divergence risk to _manage_ — land or park finished work promptly
    and keep worktrees short-lived; "don't rebase" is not a licence to park work for days.
    Never force-push `main`; never squash. Those rules are unchanged and are not weakened by
    this one.
- **Never move a branch that another worktree has checked out.** No `--update-head-ok`, no
  `git branch -f main`, no `git update-ref refs/heads/main` from a linked worktree. To
  unshallow, use plain `git fetch --unshallow` (it touches only remote-tracking refs).
- **Rewinding is not debugging.** Never `reset` `main` to an older commit to "see if my
  change caused it" — that destroys concurrent work. Diagnose read-only: `git bisect`,
  `git stash`, or a throwaway `git worktree add --detach <dir> <rev>` you can delete.
  A `git reset` on shared `main` requires explicit owner permission.
- **Recovery when history looks wrong:** the objects are almost certainly still there — check
  `git reflog show main` before doing ANYTHING. Compare the on-disk state to a known commit by
  tree hash (stage everything into a throwaway `GIT_INDEX_FILE`, `git write-tree`, compare);
  when they match, `git reset --hard <good-commit>` restores history with zero content change.
  Tag a snapshot first (`git commit-tree` + `git tag`) so nothing is unreachable.
- **Verify before you report green.** `nix build .#pkg` succeeding does NOT mean a host config
  evaluates — the `services.homelab-api.pkg` lambda bug (docs/mkpackageoption-lambda-bug.md)
  survived months exactly that way. Eval the hosts you touched; `nix flake check` runs the
  `option-decls` check that forces every option declaration.

## Fleet deploys (owner + Controller only)

Deploys publish state to the LIVE fleet (augustus = Kanidm IDM, cicero = step CA) — same
authorization shape as publishing a PR:

- **Only the owner and the Controller agent (top-level T3 thread) deploy.** Workers (subagents /
  child threads) and ordinary coding-agent sessions NEVER run `deploy`, `morph`,
  `nixos-rebuild switch`, `darwin-rebuild switch`, or the legacy `remote-build-*` commands
  against a host, and never solicit a sudo password. They stop at committed work in their
  worktree/branch and report that a deploy is pending.
- GitHub Actions CI/CD that deploys the fleet on merge to `main` is planned; until it lands,
  deploys remain manual per the `deploying-hosts` skill (owner + Controller only).
- The mechanism: devshell `deploy <host|all>` (`scripts/deploy.sh` → morph for the remote NixOS
  hosts via `deploy/fleet.nix`, local rebuild for the workstation, ssh + darwin-rebuild for mini),
  gated on a browserless short-lived step-ca SSH user cert (`deploy-ssh-cert` + the socket-activated
  token broker; design + citations in `docs/morph-deploy-plan.md`, live provisioning in
  `docs/deploy-runbook.md`).
- Pre-deploy checklist, order constraints (aedilis-first for DNS/vhost changes, augustus before
  cicero for identity changes, mini only after the work is merged to `origin/main`), the one-shot
  `request_secret` → `--passcmd` sudo mechanics, and post-deploy reporting:
  `.opencode/skills/deploying-hosts/SKILL.md`.
- No NOPASSWD sudo anywhere; `DEPLOY_SKIP_CERT=1` is an emergency-only escape, not for production.

## Skill Index (detailed, loads on demand)

| Skill                     | Use when                                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validation`              | Running checks, fixing lint/type/test failures, doing anything with Nix evaluation                                                                                      |
| `adding-endpoints`        | Adding/modifying homelab-api endpoints, handlers, schemas, tests                                                                                                        |
| `adding-client-certs`     | Adding step-ca client-cert uses: hand-coded provisioners, UUID extension, serial→user maps, sops secrets, issuance/renewal                                              |
| `adding-openclaw-skills`  | Creating/editing OpenClaw agent skills in `openclaw-skills/`, wiring skill env vars, deploying skills to mini                                                           |
| `effect-services`         | Writing Effect services/layers, using vendored `./repos/` references                                                                                                    |
| `frontend`                | Editing `packages/homelab-frontend` (Astro, SolidJS, nanostores)                                                                                                        |
| `creating-libs`           | Standing up a new publishable lib under `lib/` (@rae-hill/* npm publishing, RsLib/TypeDoc/RsPress, semantic-release)                                                    |
| `nix-hashes`              | `yarn.lock` changed or "fetchYarnDeps hash is out of date" build error                                                                                                  |
| `nix-services`            | systemd services, OCI containers, or failure-notifs in `nix-config/`                                                                                                    |
| `port-assignments`        | Adding/changing ports, firewall rules, or `service-registry.nix`                                                                                                        |
| `controller-workflow`     | CONTROLLER ONLY: operating as a Controller agent — worktrees, delegating workers, branch push, PR creation/delegated review/merge-commit merge, GitHub SSH+YubiKey auth |
| `reviewing-pull-requests` | Reviewing a GitHub PR — as a human-opened review session or a delegated stronger-model reviewer (findings contract, read-only rules)                                    |
| `deploying-hosts`         | OWNER + CONTROLLER ONLY: deploying hosts (`deploy <host>`, morph, deploy order, sudo via request_secret)                                                                |
