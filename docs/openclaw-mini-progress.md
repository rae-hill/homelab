# OpenClaw on mini — Progress & Handoff Log

Living document. Plan: [./openclaw-mini-plan.md](./openclaw-mini-plan.md).
Newest entries first. Agents: append, don't rewrite history.

---

## 2026-12-19 — Session 12: base includes moved INTO the config dir (nix-darwin symlink chain broke the guarded reader)

- **Symptom on mini:** gateway exits on config load with "Include file failed security
  checks (regular file, max 2097152 bytes, no hardlinks)". Error 1 ("Include path escapes
  config directory") was already handled by `OPENCLAW_INCLUDE_ROOTS`.
- **Diagnosis (repos/openclaw v2026.10.5 src/config/includes.ts):** the guarded reader
  (`readConfigIncludeFileWithGuards`) pins the fs-safe open to the REALPATH-matched root
  (`rootRealDir`, here `/nix/store`) while opening the `/etc` spelling. On nix-darwin
  `/etc/openclaw/base/X` is a DOUBLE symlink chain (`→ /etc/static/… → /nix/store/…`;
  per-file `ln -s` in `modules/system/etc.nix`), so the pinned open rejects it. REAL files
  inside the config dir pass trivially (lexical root = config dir, realpath inside it,
  regular, nlink 1).
- **Fix (service.nix):** the wrapper now syncs real copies of the base sections into
  `~/.openclaw/base/*.json5` at every start (idempotent; Nix stays authoritative), and the
  seed's five `$include`s are RELATIVE (`base/gateway.json5` …). A second one-time
  migration rewrites `/etc/openclaw/base/` include paths in a live `openclaw.json` to
  `base/` (backup `openclaw.json.pre-base-migration.bak`, no-op for configs already on
  `base/` — including the owner's by-hand fix on mini). `/etc/openclaw/base` and both
  `OPENCLAW_INCLUDE_ROOTS` exports are retained (other tooling references them).
- **Tradeoff (accepted):** `~/.openclaw/base/` is inside the config dir, so openclaw's
  "exterior include" write refusal no longer applies; the copies keep the store's 0444
  mode so writers fail at the OS instead, and a manual edit (or root-owned write) would be
  overwritten at the next gateway start.

---

## 2026-12-05 — Session 11: immutable config REPLACED with Nix base + user-override model ($include); OPENCLAW_NIX_MODE dropped (implemented, NOT yet deployed)

- **Ask (jacob):** remove the config immutability ("annoying"); keep a declarative Nix base
  but let user preferences override it. Research done against vendored `repos/openclaw`
  @ v2026.10.5 (initialized the submodule shallow at the pinned tag) + bundled docs.
- **Native mechanism = `$include`** (src/config/includes.ts, docs gateway/configuration/
  common-tasks.md "Split config into multiple files"):
  - Section-level `{ $include: "<file>" }`; sibling keys deep-merge AFTER the include and
    WIN (objects recurse; **arrays CONCATENATE** — a base array can't be replaced by a
    sibling, only by dropping the `$include`). Env `${VAR}` substitution runs AFTER include
    resolution (src/config/io.read-helpers.ts resolveConfigForRead), so the sops pattern
    keeps working inside base files.
  - Confinement: includes resolve only inside the config dir **plus `OPENCLAW_INCLUDE_ROOTS`**
    (src/config/paths.ts resolveIncludeRoots). Lexical check + realpath recheck → we allow
    `"/etc/openclaw:/nix/store"` (/etc entries are store symlinks).
  - Write semantics: includes admitted via INCLUDE_ROOTS are **read-only for openclaw
    writers**; `config set` on a Nix-owned key refuses with "would flatten $include-owned
    config at <section>" (src/config/include-write-boundary.ts, io.write-prepare.ts). Writes
    to non-owned sections persist to the root file with directives preserved
    (preserveUntouchedIncludes). A ROOT-level `$include` would refuse ALL writes (test:
    io.write-config.test.ts "rejects root-include partial writes") → chose section-level.
  - **Hardlink landmine:** the guarded include reader (fs-safe `openRootFileSync`, default
    `rejectHardlinks=true`; src/infra/boundary-file-read.ts) rejects nlink>1 files — and nix
    store auto-optimisation hardlinks byte-identical store files. Every base section file
    therefore carries a file-specific header comment (store-unique content).
  - First-party `nix-openclaw` (HM module) offers NO base+override model — it's the same
    fully-immutable NIX_MODE approach we had.
- **Implementation (nix-config/modules/ai/ai-openclaw/service.nix, rewritten):**
  - `openclawBase` runCommand renders 5 JSON5 sections (gateway/logging/mcp/skills/update)
    → `environment.etc."openclaw/base".source` (dir symlink; the old
    `environment.etc."openclaw/openclaw.json"` is gone). `gateway.reload.mode` off→**hybrid**
    (user edits hot-apply); base `update.checkOnStart=false` suppresses the update campaign
    - its telemetry ping that NIX_MODE used to suppress (schema key verified:
      src/config/zod-schema.root-shape.ts:81-98).
  - `openclawSeed` (writeText) = user-file skeleton: 5 section `$include`s of
    `/etc/openclaw/base/*.json5` + user-owned `agents.defaults.model.primary: openrouter/auto`.
  - Wrapper: **seeds `~/.openclaw/openclaw.json` only when absent** (never clobbers again) +
    one-time migration: old layout re-copied the /etc render at every start and ALL writers
    refused, so a file whose first line is the old `// Rendered by nix-config (…)` marker
    provably has no user data → `mv` to `openclaw.json.nix-rendered.bak` + reseed. Exports
    `OPENCLAW_INCLUDE_ROOTS` and `OPENCLAW_NIX_CONFIG_BASE="${openclawBase}"` (new restart
    tie — replaces OPENCLAW_SKILLS_DIR; skills+mcp derivations are base inputs). **Dropped
    `OPENCLAW_NIX_MODE=1`**; kept `OPENCLAW_SERVICE_REPAIR_POLICY=external` (doctor won't
    install its own LaunchAgent). `environment.variables.OPENCLAW_INCLUDE_ROOTS` set
    system-wide so the interactive CLI resolves includes too.
  - Consequences of dropping NIX_MODE (accepted): `openclaw update` would attempt npm
    self-update (don't run it; darwin-rebuild owns updates); plugins install now allowed
    (writes ~/.openclaw); doctor --fix can repair USER sections (include-owned ones still
    refuse); $include configs are exempt from openclaw's automatic startup migrations
    (schema bumps = manual nix-config work, same as before).
- **Validation (this worktree; darwin build not possible on Linux):** nixfmt --check ✓;
  `nix eval .#darwinConfigurations.mini.config.system.build.toplevel.drvPath` ✓; extracted
  the base buildCommand from `nix derivation show` and executed it locally → all 5 JSON5
  files parse (json5 npm) ✓; seed parses ✓; wrapper text extracted from its drv + reviewed,
  shellcheck shows only pre-existing SC2155 warnings ✓; **composition proof:** merged
  seed+base with openclaw's include semantics and diffed vs the old flat render — only
  intended deltas (`reload.mode` hybrid, new `update`, proton-mail-mcp path differs solely
  because `${self}/missing-hashes.json` rehashes on any dirty-tree eval) ✓.
- **NOT yet done:** commit; deploy on mini (`darwin-rebuild switch`); live smoke test
  (gateway start, `$include` resolution through /etc symlink chain, Control UI config tab,
  `openclaw config set agents.defaults.userTimezone …` lands in the user file, a Nix-owned
  key refuses with the flatten message, migration backup created). Note: openclaw persists
  writes as plain JSON — the seed's explanatory comments vanish on first `config set`;
  durable docs live in .opencode/skills/adding-openclaw-skills/SKILL.md.

## 2026-12-03 — Session 10: `gateway auth-token --show` / `doctor --generate-gateway-token` failures diagnosed as by-design; interactive CLI token wrapper added

- **Symptom (jacob, on mini, trying to sign into the Control UI):** `openclaw gateway
  auth-token --show` → "No configured Gateway token is available. Run `openclaw doctor
  --generate-gateway-token`…"; `openclaw doctor --generate-gateway-token` → "Doctor could not
  enter maintenance. An agent database is in use."
- **Diagnosis — both by design, nothing broken** (file refs = repos/openclaw @ v2026.10.5):
  - `auth-token --show` resolves config `gateway.auth.token` → **calling shell's**
    `OPENCLAW_GATEWAY_TOKEN` (src/commands/gateway-auth-token.ts:38, src/gateway/
    auth-token-resolution.ts:36-41). We deliberately populate NEITHER: the token never touches
    the config/store, and the wrapper exports it only inside the launchd gateway process. The
    command's `doctor` suggestion is generic mutable-install advice and does not apply here.
  - `doctor --generate-gateway-token` fails twice over: (a) maintenance needs an exclusive
    agent-DB lease, held by the running KeepAlive gateway (the observed error); (b) even with
    the gateway stopped it's the wrong path under Nix — NIX_MODE refuses token generation
    (docs/install/nix.md) and the wrapper squashes `~/.openclaw/openclaw.json` from the /etc
    render at every start, so nothing doctor writes survives. **Token rotation flow here =
    edit sops `openclaw_gateway_token` in secrets/mini.yaml + rebuild mini.**
- **Ergonomics gap (real):** ANY CLI command that talks to the running gateway
  (`devices list/approve`, `dashboard`, `auth-token --show`) needs the token in its own env —
  interactive shells had none. **Fix (service.nix):** `programs.zsh.interactiveShellInit`
  defines an `openclaw()` wrapper that reads `/run/secrets/openclaw_gateway_token` (0400 jacob)
  per-invocation into `OPENCLAW_GATEWAY_TOKEN` and `command openclaw "$@"`; falls through when
  the secret isn't readable. Token never lands in global env or the store. Merges cleanly with
  the existing homebrew shellenv line (types.lines). Eval-verified: rendered init ✓, mini
  toplevel drvPath ✓. Needs a mini rebuild to take effect.
- **Control UI sign-in path (docs/web/control-ui.md:246-248, control-ui/connect-and-pair.md):**
  token value = `cat /run/secrets/openclaw_gateway_token` on mini (jacob, no sudo) or
  `sops -d --extract '["openclaw_gateway_token"]' nix-config/modules/ai/ai-openclaw/secrets/mini.yaml`
  from the workstation. Browser needs the mTLS client cert for
  `https://openclaw.plato-splunk.media` (Caddy gate). Login screen → paste token into the
  single "Gateway secret" field (gateway auth runs BEFORE device pairing). First connection
  from a new browser profile then requires one-time pairing approval: keep the tab connected
  and run `openclaw devices list` + `openclaw devices approve <requestId>` on mini (post-fix:
  bare commands; pre-fix: prefix `OPENCLAW_GATEWAY_TOKEN="$(cat /run/secrets/openclaw_gateway_token)"`).
  Loopback auto-approve does NOT apply through Caddy (proxied headers); it only applies to
  direct `http://127.0.0.1:18789` connections on mini itself.

---

## 2026-11-09 — Session 9: Control-UI "stale assets" root-caused in vendored source; fixed via pinned build-identity env; openclaw vendored as subtree

- **jacob chose GitHub-source packaging (option A)** over the npm artifact (option B, kept as
  validated fallback: `flake.packages.*.openclaw-npm` + vendored lockfile, commit `465b39c48c3f`).
- **Vendored** `repos/openclaw/` subtree @ tag `v2026.10.5` (shallow fetch + `subtree add
  --squash`, squashed from `1b58cb9a1b4f` — matches the release commit in the official
  build-info.json). Registered in AGENTS.md + effect-services skill tables (`c85e2d6755`).
  ⚠ **Context-injection note:** repos/openclaw ships its own AGENTS.md files (root + scripts/ +
  src subdirs) which the opencode harness AUTO-LOADS as instructions in this worktree. They
  govern upstream openclaw development (PR gates, Octopool, scripts/pr, pnpm workflows) and DO
  NOT apply to homelab tasks — ignore them; `repos/` is read-only reference per our AGENTS.md.
- **Root cause of "Stale Control UI assets" (all file refs = repos/openclaw @ v2026.10.5):**
  - Check: `src/infra/control-ui-assets.ts:332-334` — extracts buildId from index.html stamp
    (regex `^([a-zA-Z0-9._-]{1,96})-[a-f0-9]{64}$`; stamp = `<buildId>-<64hex asset hash>`),
    fails "stale" unless it equals `dist/build-info.json`'s buildId (or is literally `"dev"`).
  - Server stamp: `scripts/write-build-info.ts` (runs in `pnpm build`) — honors env
    `GIT_COMMIT`/`GIT_SHA` (must be full 40-hex, throws otherwise), `OPENCLAW_BUILD_TIMESTAMP`
    (strict ISO-8601 UTC, regex-validated + canonicalized), `OPENCLAW_CONTROL_UI_RELEASE_BUILD`
    ("1" adds `-release-` segment), `OPENCLAW_CONTROL_UI_BUILD_ID` (direct override).
  - UI stamp: `scripts/ui.mts` → `resolveBuildIdentityEnvironment`
    (`scripts/lib/build-identity.mts`): if `OPENCLAW_BUILD_TIMESTAMP` or
    `OPENCLAW_CONTROL_UI_BUILD_ID` set externally → identity pinned from env. ELSE the reuse
    path requires `existing.commit === buildEnv.GIT_COMMIT` — in the Nix sandbox there's no git
    (commit null both sides but format/timestamp differ) → regenerates with a FRESH `new Date()`
    minutes after `pnpm build` wrote build-info.json → guaranteed mismatch. Two different
    fallback formatters explain the odd strings in jacob's log (UI omits the year:
    `2026.10.5-11-09T19-06-59.368Z` vs expected `2026.10.5-2026-11-09T19-04-30.279Z`).
  - Shared derivation: `ui/src/build-info-normalizers.ts` ("Shared build identity normalization
    for the runtime artifact and Vite config"): buildId = `[version, release?, commit12,
    builtAt].filter(Boolean).join("-")` sanitized to `[a-zA-Z0-9._-]`, ≤96 chars, fallback
    "dev". `ui/vite.config.ts` consumes the same env → identical buildId when env is pinned.
- **Fix (service.nix):** `pkgs-unstable.openclaw.overrideAttrs` adding
  `env.GIT_COMMIT = "1b58cb9a1b4f4353e1add63c8506db4d890962e8"` (tag sha) +
  `env.OPENCLAW_BUILD_TIMESTAMP = "2026-10-18T17:23:40.943Z"` (official release builtAt) —
  both phases derive buildId `2026.10.5-1b58cb9a1b4f-2026-10-18T17-23-40.943Z`; our
  build-info.json becomes byte-equivalent to the published artifact's. No sed/patching of
  outputs. Bump procedure in service.nix comment (ls-remote tag sha + published builtAt).
- **Verification COMPLETE (linux build of the overridden derivation):** build-info.json buildId =
  `2026.10.5-1b58cb9a1b4f-2026-10-18T17-23-40.943Z` (identical to official release); index.html
  stamp = same buildId + `-010f9999…fda6` where the 64-hex asset hash is BYTE-IDENTICAL to the
  npm-published artifact's — the pinned-identity source build reproduces the official Control UI
  bit-for-bit; `openclaw --version` ✓ (no node nag; nixpkgs wraps nodejs-slim_24). On mini the
  pnpmDeps FOD is UNCHANGED by overrideAttrs (cached from first build) — rebuild = install +
  build + ui:build only (~30-60 min, one-time per version bump; no binary cache: insecure-marked).
- Side findings this session: npm artifact validated end-to-end as fallback (`openclaw
  --version` ✓, stamps consistent by construction); `openclaw gateway status` "port in use" was
  the missing system-wide `OPENCLAW_SERVICE_REPAIR_POLICY` (session 8); node-26 vs node-24 both
  draw a cosmetic "unsupported Node" nag (CLI check stricter than engines range — ignored).

---

## 2026-11-09 — Session 8: "Port 18789 already in use" = CLI detection artifact; system-wide repair policy

- **Symptom:** `openclaw gateway status` on mini → "Port 18789 already in use", PID = nix-store
  node. **Not a conflict** — that PID is our launchd agent running the gateway (healthy); the
  CLI just didn't know an external supervisor owns it: `OPENCLAW_SERVICE_REPAIR_POLICY=external`
  was exported only inside the wrapper, not in interactive shells. Without it, status looks for
  upstream's own LaunchAgent (`ai.openclaw.gateway`), finds none, and flags the port holder as
  foreign.
- **Fix:** `environment.variables.OPENCLAW_SERVICE_REPAIR_POLICY = "external"` in
  `features/openclaw/service.nix` (system-wide on mini; eval-verified). Rebuild mini to apply;
  then status/doctor are diagnostic-only for service lifecycle. Functional truth checks:
  Control UI, `curl http://127.0.0.1:18789/` on mini, `~/Library/Logs/openclaw/gateway.log`.
- **DECISION — rejected switching to openclaw self-managed daemon** (`openclaw gateway install`),
  jacob's initial instinct, for: (1) under `OPENCLAW_NIX_MODE=1` install/self-mutation flows are
  REFUSED by design; (2) dropping NIX mode to allow it would move secrets from sops→/run/secrets
  (0400) to plaintext `~/.openclaw/.env`, un-manage the plist (drift, no rollback), and re-enable
  config writers behind nix-config's back; (3) upstream's own `openclaw/nix-openclaw` HM module
  uses this same external-agent pattern. Revisit only if upstream's external-manager support
  degrades CLI ergonomics further.

---

## 2026-11-09 — Session 7: incident — openclaw vhost cert-less after deploy (DNS-after-Caddy ordering)

- **Symptom:** caddy on mini logged "no matching certificates and no custom selection logic" for
  openclaw.plato-splunk.media; TLS handshake → `tlsv1 alert internal error`. jellyfin fine.
- **Diagnosis (from workstation, curl + controls):** mini-caddy-metrics (same cert-less mTLS
  `tls { client_auth }` form) HAS a valid step-ca cert ⇒ rendered form is fine. DNS resolves NOW
  but didn't when mini's Caddy restarted (aedilis was rebuilt after mini — reversed checklist
  order). step-ca ACME http-01 needs the name resolvable at issuance; Caddy does NOT retry failed
  issuance for static sites until reload/restart. step-ca policy = `*.plato-splunk.media`
  wildcard (services/step-ca.nix:59) ⇒ not a blocker.
- **Fix:** `sudo launchctl kickstart -k system/org.nixos.caddy` on mini (daemon Label verified:
  `org.nixos.caddy`); expect "certificate obtained successfully" in /etc/caddy/logs/caddy.err.log.
- **LESSON for every future vhost addition:** deploy **aedilis first** (Technitium record must be
  live), THEN the app host — or restart that host's Caddy after DNS lands. If a vhost is
  cert-less after deploy: check DNS resolution first, then kickstart caddy; don't suspect the
  mTLS/rendered form (proven working).

---

## 2026-11-09 — Session 6: mutability model documented (skills/plugins/state vs Nix-managed config)

Doc-verified against v2026.10.5 (subagent `ses_e3e353883ffeIYACPG0eSRmH1k`; doc paths cited).
Jacob's operating model: config = Nix-only; skills = ad-hoc OK; plugins = Nix-based only.

- **Config is squashed on every gateway start** (wrapper `cat`s the Nix render over
  `~/.openclaw/openclaw.json`); `reload.mode: "off"`; NIX_MODE refuses ALL config writers —
  exact list (docs/install/nix.md): setup, onboarding, mutating `openclaw update`, plugin
  install/update/uninstall/enable(+disable per cli/config.md), `doctor --fix`,
  `doctor --generate-gateway-token`, `openclaw config set`. Refusals print a redacted merge
  patch to apply in nix-config. Doctor `--fix --non-interactive` still repairs writable STATE
  (SQLite/sessions/plugin state) — never the config file.
- **State persists** (docs/help/faq/where-things-live-on-disk.md): `~/.openclaw` = channel/
  provider state, auth profiles, sessions, logs, shared skills, workspace (default
  `~/.openclaw/workspace`), `extensions/` (plugins), `worktrees/`, per-agent workshop-skills.
- **Skills = file drops, zero config** (docs/tools/skills.md, skills-config.md): dir with
  `SKILL.md` (YAML frontmatter + markdown body); discovery up to 6 levels deep; precedence
  (highest first): `<workspace>/skills` → `<workspace>/.agents/skills` → `~/.agents/skills` →
  `~/.openclaw/skills` (managed/local) → workshop-skills → bundled → `skills.load.extraDirs` +
  plugin skills. `skills.load.watch` default true (hot refresh on SKILL.md change).
  `skills.load.extraDirs` accepts absolute paths ⇒ **Nix store paths work** (lowest precedence —
  bundled shadows same-name). Gating: `skills.entries.<key>.enabled`, `skills.allowBundled`,
  per-agent `agents.defaults.skills` / `agents.entries.*.skills`.
- **Plugins** (docs/gateway/config-extensions.md, cli/plugins.md): auto-discovered from
  `~/.openclaw/extensions` + `<workspace>/.openclaw/extensions`, plus `plugins.load.paths`
  (filesystem paths first-class; docs example = dir path) ⇒ Nix pattern: store path in
  `plugins.load.paths` + `plugins.entries.<id>.{enabled,apiKey,env,hooks,config}` in the
  rendered config. Caveat: hand-dropped dirs in `~/.openclaw/extensions` WOULD auto-load
  (state dir is mutable) — for strict Nix-only, add `plugins.allow`/`deny` (deny wins) when the
  first plugin lands.
- **$include hybrid escape hatch** (docs/gateway/configuration/common-tasks.md) — designed but
  NOT implemented (jacob: "don't worry about implementing"): root-level
  `$include: "./openclaw-local.json5"`(resolves under config dir =`~/.openclaw/`, survives
  overwrite) with Nix keys as siblings → siblings merge AFTER includes and OVERRIDE them;
  single-file include replaces containing object; arrays deep-merge later-wins (≤10 levels);`OPENCLAW_INCLUDE_ROOTS`(`:`-sep) extends beyond config dir and those stay read-only for
  openclaw writes. Implementation would need wrapper`touch`of an empty`{}` fragment
  (missing include = startup failure) — ~10-line change to service.nix when wanted.

---

## 2026-11-09 — Session 5: mini deployed; JSON5 `#`-comment bug fixed (config parse failure)

- **mini built + deployed successfully** after jacob added the missing `kagi_api_key` to
  `secrets/mini.yaml` (the earlier `manifest.json.drv` exit-1 was sops-nix's checkPhase
  (`sops-install-secrets -check-mode=sopsfile`) rejecting a declared-but-absent key — diagnosed
  by comparing `secretNames` in service.nix against mini.yaml's plaintext key names).
- **Bug (mine):** the protonmail env comment block in the rendered `openclaw.json` used `#`
  comments — JSON5 allows ONLY `//` and `/* */`. `openclaw config validate` failed:
  "JSON5: invalid character '#' at 45:11" ⇒ gateway crash-looped (exit 78 + KeepAlive).
  Fixed to `//` in `features/openclaw/service.nix`.
- **NEW VALIDATION RULE for future agents: after ANY edit to the rendered openclaw.json text,
  parse-check it locally before deploy:**
  ```sh
  nix eval --raw '.#darwinConfigurations.mini.config.environment.etc."openclaw/openclaw.json".text' > /tmp/opencode/openclaw-rendered.json5
  nix develop --command zsh -c "node -e \"require('json5').parse(require('fs').readFileSync('/tmp/opencode/openclaw-rendered.json5','utf8'));console.log('PARSE_OK')\""
  ```
  (json5 is a transitive dep in node_modules). Parse stage only — schema validation still needs
  `openclaw config validate` on mini.
- Post-fix verification: parse ✓ (keys gateway/logging/agents/mcp; servers kagi+protonmail;
  `${VAR}` placeholders intact in protonmail env).
- jacob: rebuild on mini (fast — only the config/wrapper generation changes; openclaw itself is
  cached), then `openclaw config validate` + `openclaw gateway status` + check
  `~/Library/Logs/openclaw/gateway.log`.

---

## 2026-11-09 — Session 4: mTLS enabled on the openclaw vhost; secrets staged by jacob

- **jacob filled in all five sops secrets** in `secrets/mini.yaml` (his confirmation; contents
  never seen by agents — by design).
- **mTLS on `openclaw.plato-splunk.media`** (jacob: "lock agents down with mTLS"; iPad + iPhone
  hold client certs): `features/openclaw/catalog.nix` now sets `tls.gate.mtls.trustPoolFile =
  config.constants.ca.rootCert` + `tls.cert.shared = {}` — identical gate to mini's metrics
  vhosts. Rendered fragment verified via eval:
  `tls { client_auth { mode require_and_verify; trust_pool file { pem_file <store>/certs/alford-root.crt } } }`
  - `reverse_proxy 127.0.0.1:18789`, server cert via Caddy-native ACME (global `acme_ca` →
    step-ca). Gateway **token auth stays on behind mTLS** (cert = device factor, token = operator
    factor). Devices without a client cert now fail the TLS handshake — intended.
- ⚠ **Gotcha recorded:** `config.constants.*` lives in the FLAKE-PARTS config — `rootCert` must
  be bound in the file-level module let (outer `{ config, ... }:`), NOT inside the
  `flake.modules.darwin.*` module body whose `config` is the darwin system config (eval error
  "attribute 'constants' missing"). Same structure as `mini-jellyfin/catalog.nix`.
- Mini toplevel eval ✓ after the change. Deploy order unchanged: **aedilis first** (DNS before
  HTTP-01), then mini. Post-deploy browser flow: client-cert handshake → paste gateway token →
  one-time device pairing approval on mini.
- Also this session (earlier): `doSTARTTLS: true` hardening in proton-mail-mcp (commit
  `dfcee921b2b8`) — STARTTLS now REQUIRED, never cleartext fallback.

---

## 2026-11-09 — Session 3: labeling enabled, PHASE 3 vhost + DNS implemented, main-checkout yarn verified

### Changes (all validated via eval; committed this session)

- **Labeling ENABLED** (`features/openclaw/service.nix` → `mcp.servers.protonmail.env`):
  `PROTON_MCP_OPERATIONS: "read,label"`, `PROTON_MCP_ALLOWED_LABELS: "Declined,Applied,Needs
  Follow-Up,Job Hunt"` (jacob's exact label names — case-sensitive match against Proton labels;
  spaces fine, CSV splits on commas only; `mail_list_labels` will show which exist on the account,
  `mail_add_label` creates missing label folders via IMAP CREATE).
- **Phase 3 vhost**: new `features/openclaw/catalog.nix` (`flake.modules.darwin.openclaw-catalog`,
  imported from complete.nix) → `homelab.catalog.openclaw`: subdomain `openclaw`, host mini,
  `backend.reverseProxy.port = 18789`, `tls.cert.shared` (Caddy-native ACME via step-ca; NO mTLS —
  tailnet-only name + gateway token auth), `dns.tailnet`, managedBy caddy+dns.
- **Technitium provisioning**: `service-registry.nix` catalogDns += `openclaw = mkCatalogDns
  "openclaw" "openclaw" "mini";` → verified in aedilis eval: A `100.111.29.21` + AAAA
  `fd7a:115c:a1e0::db01:1d31` for `openclaw.plato-splunk.media` in
  `services.technitium-server-complete.provision.ensureDnsRecords.zones`.
- **Mini Caddy fragment verified**: `catalog-sites.caddy` renders
  `https://openclaw.plato-splunk.media { reverse_proxy 127.0.0.1:18789 }`.
- **Gateway config hardened for the reverse proxy** (research subagent
  `ses_e3ea3dbd3ffeaf228UvW5yrZm1`, docs verified at tag v2026.10.5):
  - `gateway.trustedProxies: ["127.0.0.1"]` — WITHOUT this, same-host proxied traffic gets
    HTTP 403 `proxy_attribution_required` / WS auth failure (docs: rate-limiting.md "Unconfigured
    same-host reverse proxies"). The #1 would-be failure.
  - `gateway.publicOrigin: "https://openclaw.plato-splunk.media"` — feeds `controlUi.allowedOrigins`;
    custom domains are NOT auto-accepted (only loopback/RFC1918/link-local/.local/.ts.net/CGNAT),
    so browser origin checks would reject the vhost without it. Do NOT use `["*"]` or
    `dangerouslyAllowHostHeaderOriginFallback`.
  - Kept `auth.mode: "token"` — `trusted-proxy` mode is for identity-aware proxies only (docs
    "When NOT to use": plain TLS terminators). Kept `bind: "loopback"` (correct when proxied).
  - Caddy side needs nothing extra (WS Upgrade + XFF rebuild automatic). HSTS could be added at
    the vhost later (single TLS termination point) — skipped for now.
- **yarn/hashes in main checkout** (`~/git/homelab`): `yarn install` (devshell) → link-step only,
  tree clean afterward; `update-missing-hashes` → no change. FOD hash
  `sha256-qVDumxrjcdoORTq1Q0HooA0levjmDwsMsacZOeFokjk=` (session 2) still current. Nothing to update.
- **STARTTLS hardening** (jacob question → verified vs imapflow 2.x types.d.ts): `doSTARTTLS:
  true` now REQUIRED for starttls mode — without it ImapFlow is opportunistic and would continue
  CLEARTEXT with only a warning if STARTTLS were stripped. Bridge default mode = STARTTLS
  (127.0.0.1:1143, self-signed cert; `PROTON_BRIDGE_TLS_MODE=implicit` if the Bridge "Connection
  mode" toggle is switched to SSL). Trust: `rejectUnauthorized: false` ONLY for loopback hosts
  (Env refuses non-loopback without `PROTON_BRIDGE_TLS_CA_FILE` pinning the Bridge cert).
- Plan doc: phase-3 step 10 checked; tool-name drift fixed (`mail_set_read`/`mail_set_starred`,
  - `mail_list_labels`); label decision recorded. port-assignments note updated (vhost active).

### jacob: deploy notes (updated)

- **Deploy ORDER matters now: aedilis FIRST** (`remote-build-aedilis` devshell command) so
  Technitium serves `openclaw.plato-splunk.media` → mini's tailnet IP **before** mini's Caddy
  requests the step-ca cert (HTTP-01: CA resolves the name and hits mini's auto-`:80` challenge
  listener — same mechanism jellyfin already uses). Then mini: `darwin-rebuild switch --flake
  ~/git/homelab#mini`.
- First proxied browser visit to `https://openclaw.plato-splunk.media`: paste the gateway token
  ("Gateway secret") + **one-time device pairing approval on mini** (loopback auto-approve does
  NOT apply through a proxy — docs: connect-and-pair.md). Then `openclaw security audit`.
- Treat the vhost as admin-grade exposure: `/v1/*` bearer = full operator access (tailnet-only
  DNS + token auth are the boundary).
- Strict-schema reminder: `publicOrigin`/`trustedProxies` key names verified against v2026.10.5
  docs, but run `openclaw config validate` on mini post-deploy (exit 78 = unknown key).

---

## 2026-11-09 — Version decision: openclaw stays on nixpkgs 2026.10.5 (jacob, confirmed)

- Upstream is ahead: **v2026.11.2** latest stable tag (v2026.11.5-beta.1 published; also
  v2026.10.10, v2026.11.1 since ours) — checked via `git ls-remote` tags.
- BUT current `nixos-unstable` HEAD **still packages 2026.10.5** (verified against
  raw.githubusercontent package.nix) — a `nix flake update nixpkgs-unstable` today gains nothing.
  Our locked unstable (rev `31ecbaca`) also has 2026.10.5.
- Derivation takes `version ? "2026.10.5"` but hardcodes `src.hash` + `pnpmDepsHash` for that tag
  ⇒ riding v2026.11.2 now would need `overrideAttrs` with self-computed hashes (multi-GB pnpm FOD,
  manual hash upkeep per bump, drift from nixpkgs-maintained packaging + our vendored corroboration).
- **DECISION: deploy 2026.10.5** (matches our v2026.10.3–10.5 config-schema research — best-validated
  pairing). Bump later via one-liner `nix flake update nixpkgs-unstable` once nixpkgs's updateScript
  lands 2026.11.x (typically days). If bumped: re-run `openclaw config validate` on mini (strict
  schema, exit 78 on drift) and re-verify `mcp.servers`/gateway keys against the new bundled docs.
- `allowInsecurePredicate` keys on pname (not name-version), so version bumps won't break mini's eval.

---

## 2026-11-09 — Session 2: merged main → worktree, fast-forwarded main (merge commit `ea2368ad46a2`)

- main had advanced **38 commits** since branch point `f733fbeba7a6` (resume-tailor feature,
  new `homelab-services-browser` workspace, OpenRouter fixes, e2e/test-fixture tooling, AGENTS.md
  e2e guidance update).
- **Conflicts (only 3 files, all resolved mechanically):** `homelab-api/package.nix` +
  `homelab-ui/package.nix` (both sides refreshed the shared `fetchYarnBerryDeps` hash — main for
  the new workspace, this branch for imapflow/postal-mime) and `yarn.lock` (auto-merged cleanly;
  revalidated with `yarn install` — link-step only, no drift).
- **Resolution:** merged lockfile → single recomputed shared FOD hash
  **`sha256-qVDumxrjcdoORTq1Q0HooA0levjmDwsMsacZOeFokjk=`** set in homelab-api, homelab-ui, AND
  openclaw/mail-mcp-package.nix. `missing-hashes.json` unchanged.
- **Validation after merge:** root typecheck ✓ · root lint ✓ (0 errors) · ALL unit tests ✓
  (733 homelab-services-node + 18 proton-mail-mcp + rest) · `nix build .#homelab-api` ✓ ·
  shellcheck gate ✓ · mini toplevel eval ✓ · aarch64-darwin proton-mail-mcp eval ✓.
- ⚠ **Fresh-worktree gotcha (from main's new tooling):** unit tests in homelab-services-node need
  machine-local fixtures — run `node scripts/stage-test-secrets.mjs` once per checkout (stages
  gitignored `private/hmac-secret` + `private/jwk.json`; 627 tests fail without it). e2e uses
  `scripts/stage-e2e-secrets.mjs` via the devshell `e2e` command.
- main fast-forwarded to the merge result; worktree HEAD == main.
- Deploy checklist for phases 1+2 unchanged (part 4 below); jacob to add the FIVE sops keys +
  install Proton Bridge on mini.

---

## 2026-11-05 — Session 1 (part 4): PHASE 2 IMPLEMENTED — packages/proton-mail-mcp — committed `4d5be4757`

### What landed

- **`packages/proton-mail-mcp`** — first-party MCP stdio server on **Effect 4.1.2 core MCP**
  (`effect/ai/McpServer.layerStdio`, no external MCP SDK), ImapFlow 2.10 + postal-mime 4.2 over
  Proton Bridge IMAP. Layout: `src/{env,schemas,errors,server,main}.ts`,
  `src/services/{mail,policy}.ts` (defs), `src/layers/imap-mail.ts` (impl),
  `src/tools/{failure,read,label}.ts`; assembly is a `makeRegistrations(mail, policy)` factory
  (shared by main + tests).
- **Tools** — read (5): `mail_list_folders`, `mail_list_messages` (seq-range paging, newest
  first, pageSize clamped), `mail_get_message` (postal-mime parse, body truncation via
  PROTON_MCP_MAX_BODY_BYTES, attachment METADATA only — never content-to-disk),
  `mail_search_messages` (subject/text/from/since/unseen → IMAP SEARCH), `mail_get_unread_count`
  (STATUS). Label (5, gated): `mail_list_labels` (whitelist ∩ server), `mail_add_label` (COPY
  into `Labels/<x>`, creates folder if missing), `mail_remove_label` (conservative: resolve home
  folder via `X-Pm-Gluon-Id` header SEARCH across non-Labels/non-"All Mail" folders; REFUSES on
  0 or ≥2 matches), `mail_set_read`, `mail_set_starred`. **No send/delete/trash/move tools exist.**
- **Policy enforcement (4 layers):** (1) `McpServer.visibility` gates hide whole toolkits unless
  operation enabled (hidden = absent from listTools + calls fail not-found); (2) handler-level
  whitelist checks → `policy_denied`; (3) service-level `assertLabelAllowed` re-validation;
  (4) OpenClaw `toolFilter: {include: ["mail_*"]}` client-side.
- **Env surface:** `PROTON_BRIDGE_IMAP_HOST` (default 127.0.0.1), `_PORT` (1143), `_USERNAME`,
  `_PASSWORD`, `_TLS_MODE` (starttls|implicit), `_TLS_CA_FILE`; `PROTON_MCP_OPERATIONS` (default
  `read`; opt-in `label`), `PROTON_MCP_ALLOWED_LABELS` (required non-empty with `label`; rejects
  `/ \ NUL`), `PROTON_MCP_MAX_BODY_BYTES` (20k), `PROTON_MCP_MAX_LIST_MESSAGES` (25, cap 100).
  Validation in pure `buildEnv()` (unit-tested); TLS trust relaxed ONLY for loopback hosts,
  non-loopback requires CA pin.
- **Errors:** `MailToolFailure` schema kind ∈ bridge_unavailable | imap_error | message_not_found
  | policy_denied | mail_parse_error; ECONNREFUSED-class → bridge_unavailable ("is Bridge
  running and unlocked?"); AuthenticationFailure → creds hint.
- **Nix:** `features/openclaw/mail-mcp-package.nix` → `flake.packages.aarch64-darwin.proton-mail-mcp`
  (homelab-api pattern: nix-filter → fetchYarnBerryDeps → `yarn workspace proton-mail-mcp build`
  → nodejs_26 wrapper). New shared FOD hash **`sha256-5jb0LaHA0c+Icd7tmwt6/yKzU49N2MTeUQTuYnntVaA=`**
  set in homelab-api/homelab-ui/proton-mail-mcp package.nix (yarn.lock changed: imapflow,
  postal-mime). `missing-hashes.json` regenerated (no content change).
- **openclaw service.nix:** `mcp.servers.protonmail` wired (command = flake package, env =
  `${PROTON_*}` substitution, `PROTON_MCP_OPERATIONS: "read"` **read-only default**, toolFilter);
  sops secrets += `proton_bridge_username`, `proton_bridge_password` (wrapper exports; wait-loop
  covers all 5).

### Verification (all on linux; darwin build deferred to mini)

- `yarn workspace proton-mail-mcp typecheck` ✓ · `test` ✓ **18/18** (env validation, visibility
  policy per env, tool roundtrips vs stub service, pageSize clamp, policy_denied w/o service
  touch) · `build` (rolldown) ✓ 3.5 MB bundle.
- **End-to-end stdio smoke test of the BUILT bundle**: piped real MCP handshake → negotiated
  protocol 2025-11-25, serverInfo/instructions, `tools/list` showed exactly the 5 read tools
  (default read-only policy) with JSON Schemas. ✓
- Root `yarn lint` ✓ (0 errors, 4 pre-existing resume warnings) · root `yarn typecheck` ✓ ·
  `nix build .#homelab-api` ✓ (validates new FOD hash + lockfile) · `nix eval` darwin package
  drvPath ✓ · mini toplevel drvPath ✓ · rendered config protonmail entry ✓ (literal `${PROTON_*}`).

### Effect v4.1.2 McpServer API lessons (for future agents — none of these are in stable docs)

- Imports: `effect/ai/McpServer|Tool|Toolkit|McpProtocol|McpTest` (root `effect` barrel does NOT
  re-export ai); `NodeStdio`/`NodeRuntime` from `@effect/platform-node`; stdio needs
  `Layer.provide(NodeStdio.layer)`.
- Tool `dependencies: [Tag]` declares REQUEST-level services; handlers may `yield*` exactly those;
  discharge with `McpServer.middleware<{provides: ...}>()((effect) => Effect.provideService(...))`
  — plain layers do NOT satisfy them. Pattern: closure built service instances into
  `makeRegistrations(mail, policy)` + provideService middleware.
- Assembly per toolkit: `McpServer.toolkit(kit).pipe(Layer.provide(gate.combine(services).layer),
  Layer.provide(kit.toLayer(handlersRecord)))`; `kit.toLayer` output IS the handlers layer (don't
  double-wrap). Multiple toolkits → `Layer.mergeAll`.
- `McpServer.visibility(() => Effect<boolean>)` → `.layer`; false hides from listTools AND fails
  calls not-found. Perfect for env-policy gating with static toolkits.
- v4 gotchas: no `Either` in root barrel (use `Result` + `Effect.result`, `.failure` extraction);
  `Schema.Literals([...])` for multi-value literals (Schema.Literal takes ONE arg); no `.asVoid`
  property (use `.pipe(Effect.asVoid)`); `exactOptionalPropertyTypes` + `Schema.optionalKey` ⇒
  strip undefined keys (our `compact()` helper in schemas.ts); params schemas must be Struct-rooted;
  `McpTest.makeClient(registrations, {protocols})` = in-memory client (`.listTools()`,
  `.callTool({name, arguments})` → `{content:[{type:"text",text:JSON}], isError?}`; declared
  failures return isError results, visibility-hidden calls FAIL the effect).

### Bridge/ImapFlow research (subagent `ses_e52624c0cffehoCb7XrgdxRcS2`) — design inputs

- Bridge: 127.0.0.1:1143 IMAP (SMTP 1025), STARTTLS default (GUI toggle for implicit SSL),
  self-signed cert; creds = GUI "Mailbox details" password (revocable, ≠ account password).
  **macOS: GUI app required, no headless mode**; "Open on startup" default. Bridge down/locked ⇒
  IMAP server down (ECONNREFUSED).
- Labels = `Labels/<name>` folders, virtual multi-membership; PERMANENTFLAGS only
  `\Answered \Deleted \Flagged \Seen` (**no KEYWORDS**); apply label = COPY (idempotent);
  remove = MOVE-out to home folder. gluon engine: IMAP4rev1 IDLE MOVE UIDPLUS UNSELECT, **no
  CONDSTORE/QRESYNC/SORT**; SEARCH SUBJECT/TEXT/SINCE server-side on local cache; injects stable
  `X-Pm-Gluon-Id` header (our home-folder resolution key).
- ImapFlow **2.x API ≠ 1.x docs**: `getMailboxLock` → `{path, release()}` (NO `.mailbox` —
  counters via `client.status(path, {messages|unseen: true})`); `search()` → `number[] | false`;
  use `fetchAll` (never commands inside fetch iterator); postal-mime preferred (mailparser =
  maintenance mode). Both postalsys (Nodemailer author), MIT.

### jacob: UPDATED deploy checklist (phases 1+2 together)

1. sops — `sops nix-config/secrets/mini.yaml`, add FIVE keys (switch fails if any missing):
   `openclaw_gateway_token` (e.g. `openssl rand -hex 32`), `openrouter_api_key` (sk-or-…),
   `kagi_api_key` (kagi.com/api/keys, API credits enabled), `proton_bridge_username` (Proton
   address), `proton_bridge_password` (Bridge GUI → Mailbox details → after step 2).
2. Install **Proton Mail Bridge** on mini (paid plan), log in, enable "Open on startup"; copy the
   mailbox password into sops. Note connection mode (STARTTLS default ⇒ no extra config).
3. Deploy on mini: `darwin-rebuild switch --flake <repo>#mini` — first build compiles openclaw
   from source (no binary cache: insecure-marked, tens of minutes) + proton-mail-mcp (fast).
   ⚠ If proton-mail-mcp's fetchYarnBerryDeps reports a hash mismatch ON DARWIN, refresh per
   nix-hashes skill (expected to match the linux hash — shared lockfile, platform-neutral cache).
4. Smoke: `openclaw gateway status` · `openclaw config validate` · Control UI
   `http://127.0.0.1:18789/` (token) · ask it to search mail (`mail_search_messages`) and run a
   Kagi search · `tail ~/Library/Logs/openclaw/gateway.log` (MCP stderr shows as
   `bundle-mcp:protonmail:`).
5. **Enable labeling when ready:** edit `features/openclaw/service.nix` config →
   `PROTON_MCP_OPERATIONS: "read,label"` + `PROTON_MCP_ALLOWED_LABELS: "<exact label names,
   comma-separated>"` → redeploy. (Tell me the label list and I'll wire it.)
6. Append results/gotchas here.

### Remaining work

- Phase 2 step 9: Bridge install + end-to-end triage test through OpenClaw (jacob, on mini).
- Phase 3: `openclaw.plato-splunk.media` — `features/openclaw/catalog.nix` vhost + `catalogDns`
  entry in service-registry.nix (Technitium provisioning flows via aedilis automatically).
- OpenClaw bundled-docs verification on mini (2026.10.5 vs 2026.10.3 research: run
  `openclaw config validate`; adjust keys if drift).
- Optional later: IDLE/pooled connections, attachment download (path-scoped), trash/archive ops
  (env-gated), removeLabel multi-match heuristics.

---

## 2026-11-05 — Session 1 (part 3): PHASE 1 IMPLEMENTED (nix side) — committed `9c80ee28b`

Commits: `de93c1ced` (plan+log docs), `9c80ee28b` (phase 1: mini.nix pkgs-unstable wiring +
`features/openclaw/{complete,service}.nix` + port doc). Worktree is detached-HEAD (opencode
convention — same as the other worktrees).

### What landed

- `hosts/mini.nix`: `pkgs-unstable` specialArg (aarch64-darwin, allowUnfree +
  **`allowInsecurePredicate = x: getName x == "openclaw"`** — nixpkgs marks openclaw insecure via
  `knownVulnerabilities`; predicate keys on pname so version bumps don't break eval;
  `permittedInsecurePackages` would need exact name-version). Module list += `darwin.openclaw`.
- `features/openclaw/service.nix` (`flake.modules.darwin.openclaw-service`):
  - `environment.etc."openclaw/openclaw.json"` — JSON5 skeleton: `gateway {mode local, port
    18789, bind loopback, auth token, reload off}`, `logging.file` → `~/Library/Logs/openclaw/
    gateway.log`, `agents.defaults.model.primary: "openrouter/auto"`, `mcp.servers.kagi`
    (streamable-http, `Bearer ''${KAGI_API_KEY}` header — literal `${}` via `''${` escape,
    toolFilter include kagi_search_fetch/kagi_extract). Secrets NEVER in config text.
  - Wrapper (`writeShellScript`): waits ≤120s for the 3 sops secret files (boot race with
    `sops-install-secrets` daemon), copies /etc render → **real file** `~/.openclaw/openclaw.json`
    (openclaw avoids symlinked config layouts even read-only), broadens PATH (plist `path=[coreutils]`
    alone is too narrow), exports `OPENCLAW_CONFIG_PATH`, **`OPENCLAW_NIX_MODE=1`** (immutable
    config + NIX_PROFILES PATH discovery), `OPENCLAW_SERVICE_REPAIR_POLICY=external`,
    `OPENCLAW_GATEWAY_TOKEN`/`OPENROUTER_API_KEY`/`KAGI_API_KEY` from `/run/secrets`, execs
    `openclaw gateway run`.
  - `sops.secrets.{openclaw_gateway_token,openrouter_api_key,kagi_api_key}` owner jacob, group
    staff, mode 0400.
  - `system.defaults.loginwindow.autoLoginUser = "jacob"` (FileVault caveat — plan D2).
  - `system.activationScripts.openclawLogDir` pre-creates the log dir (launchd opens
    StandardOutPath before the wrapper's mkdir can run).
  - `launchd.user.agents.openclaw`: KeepAlive + RunAtLoad, logs → `~/Library/Logs/openclaw/
    gateway.{out,err}.log`. Label `org.nixos.openclaw`.
- `docs/port-assignments.md`: Mini 18789 row + date bump.

### Schema research (subagent `ses_e52709038ffeCX6s4gciFA8OCf`, docs tag v2026.10.3)

Verified facts used above: strict schema (unknown keys → exit 78); `${UPPER_VAR}` substitution in
ANY string value incl. mcp headers/provider apiKey (uppercase regex, `$${}` escape, missing var =
warn+visible); `$include` confined to config dir; gateway.bind enum auto|loopback|lan|tailnet|
custom; OpenAI-compat chatCompletions endpoint OFF by default; `openrouter` is a builtin provider
id, model ref `openrouter/<org>/<model>`, `OPENROUTER_API_KEY` auto-pickup; `mcp.servers` stdio
keys command/args/env/cwd, remote keys url/transport(streamable-http|sse)/headers/auth/sslVerify/
requestTimeoutMs(default 60s; 10s initial tool list)/connectionTimeoutMs, `toolFilter.include/
exclude` (globs ok), stdio env safety filter drops NODE_OPTIONS/DYLD_*; stdio server stderr →
gateway log prefixed `bundle-mcp:<name>:`; `tools.allow/deny` deny-wins, `tools.profile`
minimal|coding|messaging|full; sandbox modes off|non-main|all, backends docker|podman|ssh|
openshell|crabbox — **no macOS seatbelt backend** (skipped phase 1; revisit if Docker lands on
mini); with sandbox on, MCP tools need `"bundle-mcp"` in `tools.sandbox.tools.alsoAllow`;
`OPENCLAW_NIX_MODE=1` ⇒ writers (onboard/doctor --fix/config set/plugin install) refuse and print
redacted merge patches; state dir must stay writable; default logs /tmp/openclaw pruned 24h ⇒
`logging.file`; `openclaw config schema` / `openclaw config validate` exist for offline checks;
upstream reference impl: `openclaw/nix-openclaw` Home Manager module.

### Deployment facts discovered

- Locked nixpkgs-unstable ships openclaw **2026.10.5** (vendored docs/subtree = 2026.10.3;
  patch skew — re-validate schema on mini; `allowInsecurePredicate` already version-proof).
- **No binary cache for openclaw on aarch64-darwin** (insecure-marked ⇒ Hydra skips) ⇒ first
  `darwin-rebuild` on mini builds from source (pnpm install+build+ui:build — expect tens of
  minutes, one-time).
- sops-nix darwin (rev `ee48786`, read from store): secrets → `/run/secrets/<name>` via
  `launchd.daemons.sops-install-secrets` (RunAtLoad) + postActivation; owner/group/mode
  supported; `neededForUsers` is a no-op on macOS. **sops-install-secrets FAILS if a declared key
  is missing from mini.yaml ⇒ jacob must add the 3 keys BEFORE first switch** (or the activation
  errors — recoverable, but let's not).
- Verified on linux (eval-only): toplevel drvPath ✓, rendered config text ✓ (literal
  `${KAGI_API_KEY}` ✓), plist ✓ (Label/KeepAlive/RunAtLoad/wait4path/StandardOutPath), wrapper
  shell syntax ✓. No Linux host configs touched (openclaw feature is darwin-only data).

### jacob: phase-1 deploy checklist

1. Add secrets (workstation, your age key): `sops nix-config/secrets/mini.yaml` →
   ```yaml
   openclaw_gateway_token: <openssl rand -hex 32>
   openrouter_api_key: <sk-or-...>
   kagi_api_key: <key from kagi.com/api/keys — needs API credits enabled>
   ```
2. On mini: `darwin-rebuild switch --flake <repo>#mini` (first build = source build, see above).
3. Smoke test: `openclaw gateway status` (or `launchctl print gui/501/org.nixos.openclaw | head`)
   → `openclaw config validate` → `tail ~/Library/Logs/openclaw/gateway.log` → Control UI at
   `http://127.0.0.1:18789/` (token = gateway_token value) → ask it something that uses
   `kagi_search_fetch`.
4. Append results (esp. any schema drift at 2026.10.5) to this log.

### Phase 2 research in flight (launched this session)

- `ses_e5262a4a9ffehwu4f2peQ9cj7k` — Effect `McpServer` exact API extraction (import paths,
  layerStdio/Tool/Toolkit signatures, runnable example from tests, error handling, middleware).
- `ses_e52624c0cffehoCb7XrgdxRcS2` — Proton Bridge IMAP semantics (labels-as-folders?, MOVE/COPY,
  SEARCH support, TLS/ports, macOS GUI requirement) + ImapFlow/mailparser API patterns.
- Design consequence to verify from research: Proton "labels" are likely IMAP **folders**
  (Labels/*), so `mail_add_label` = COPY/MOVE into a whitelisted label folder — the whitelist
  env semantics may shift from flags to folder names. Resolve when research lands, BEFORE writing
  the tools layer.

---

## 2026-11-05 — Session 1 (part 2): decisions received; Effect MCP + monorepo research

### User decisions (ALL open questions resolved)

1. Mail MCP → **build first-party** Effect-based server (`packages/proton-mail-mcp`);
   `repos/proton-mcp` stays vendored as reference only.
2. Authority → **read + labeling**, granular **env-configured whitelists**
   (`PROTON_MCP_OPERATIONS`, `PROTON_MCP_ALLOWED_LABELS`); server must only _register_ permitted
   tools; no send/delete/trash. Architecture per homelab-services/-node/shared patterns.
3. **Proton Mail Bridge on mini → approved.**
4. LLM provider → **OpenRouter API key** (sops `openrouter_api_key`).
5. Channels → **Control UI / WebChat only** initially.
6. Auto-login → **yes** (`system.defaults.loginwindow.autoLoginUser = "jacob"`; option confirmed
   in vendored `repos/nix-darwin/modules/system/defaults/loginwindow.nix:18`; FileVault caveat
   noted in plan D2).
7. UI exposure → phase 3 tailnet Caddy vhost at **`openclaw.plato-splunk.media`** (jacob's chosen
   domain) — **must be added to Technitium provisioning**: `openclaw = mkCatalogDns "openclaw"
   "openclaw" "mini";` in `service-registry.nix` `catalogDns` ("# mini services" block). DNS flow
   confirmed: flake-level `catalogDns` aggregate → `homelab-service-dns` generator (aedilis-only;
   per-host catalogs are NOT visible cross-host) → `technitium-provisioning` upserts. Plus
   per-host intent entry `homelab.catalog.openclaw` (`dns.tailnet`, `managedBy.caddy/dns`) in
   `features/openclaw/catalog.nix` for the darwin caddy generator.

### Effect MCP research (subagent `ses_e529bed4affeZIabnd2RJ6Lq98`)

- **Effect v4.1.2 core ships the full MCP server** — `effect/ai/McpServer` (`layerStdio({ name,
  version, protocols, registrations })`, NDJSON-RPC over stdio; also `layerHttp`), `Tool.make` +
  `Toolkit.make` (Schema-typed params), `McpProtocol.v2025_03_26/v2025_06_18/v2025_11_25/
  v2026_07_28`, `McpServer.middleware`/`visibility` for per-request gating. No external MCP SDK
  needed.
- Stdio supply: `NodeStdio.layer` from `@effect/platform-node`
  (`repos/effect/packages/platform/node/src/NodeStdio.ts`).
- Examples/tests to copy from: `repos/effect/packages/effect/test/ai/McpServer/`
  (`RequestDependencies.test.ts` — Toolkit+Layer wiring; `McpServer.test.ts:3315` — stdio wire
  test w/ `Stdio.layerTest`; `McpConformance/`). Tool params example: `ai-docs/src/71_ai/20_tools.ts`.
- Vendored effect = **4.1.2 = exact monorepo pin** (`yarn.lock` → `effect@npm:4.1.2`). No
  workspace package depends on `@effect/ai*` provider adapters yet (not needed for an MCP server).
- `@effect/rpc` merged into core v4; McpServer is built on it internally — use McpServer, not raw RPC.
- Effect-repo skill docs: `repos/effect/.agents/skills/*/SKILL.md` (repo-development oriented;
  `effect-development` points to `ai-docs/src/71_ai/` + generated `repos/effect/LLMS.md`).

### Monorepo / Nix packaging research (subagent `ses_e529ba533ffeHpiFV9Otpgz967`)

- Library packages export **TS sources directly** (`exports → ./src/index.ts`); only deployables
  bundle (`rolldown -c` → `dist/bundle/`, e.g. homelab-server). ESM everywhere; yarn 4.14.1;
  `.yarnrc.yml` = `nodeLinker: node-modules` → **`docs/nix-nodejs-services.md` PnP sections are
  stale** (bundle+wrapper pattern still valid).
- New-package checklist: `package.json` (type module; scripts lint/typecheck/test[/build];
  workspace:* deps), `tsconfig.json` + `tsconfig.src.json` (extends `../../tsconfig.base.json`,
  noEmit, types node), `vitest.config.ts` (`mergeConfig` from `../../vitest.shared.js`),
  `eslint.config.mjs` (re-export root config), `rolldown.config.js` (see homelab-server's
  `stubOptionalNative` plugin). Root `yarn lint/typecheck/test` (workspaces foreach) auto-picks
  up new packages.
- Env/config pattern: tag in `homelab-services/src/config/env.ts`
  (`Context.Service<Env, EnvDef>()("homelab-api/config/env/Env")`) + `EnvLive` with
  `Config.schema`/`Config.withDefault` in `homelab-server/src/env.ts`; layer composition in
  `homelab-server/src/main.ts` (`Layer.provide` chain + `NodeRuntime.runMain`).
- Nix: mirror `nix-config/modules/features/homelab-api/package.nix` — nix-filter over monorepo →
  `fetchYarnBerryDeps` (fixed hash + `${self}/missing-hashes.json`, `YARN_ENABLE_SCRIPTS=0`) →
  `yarn workspace <pkg> build` → copy `dist/bundle` → `$out/bin` wrapper on `nodejs_26`.
  `flake.packages` currently exposes x86_64-linux + aarch64-linux → **add aarch64-darwin**
  (flake `systems` already includes it; bundle output is platform-neutral JS).
- After any `yarn.lock` change (new deps: imapflow, mailparser): refresh `fetchYarnBerryDeps`
  hash per `nix-hashes` skill + regenerate `missing-hashes.json`.

### Plan status

`docs/openclaw-mini-plan.md` → **PLAN COMPLETE, ready for implementation** (phases 1–3, step
checklist, package blueprint, all decisions D1–D8). Nothing implemented in nix-config/packages yet.

---

## 2026-11-05 — Session 1: research, vendoring, security audit (planning only; nothing deployed)

### Git state

- Worktree branch (off `main`), commits so far:
  - `597e1ab556e3` — merge: subtree add `repos/proton-mcp/` (squashed `90ab1a2dd30b`,
    upstream `jorgenclaw/proton-mcp` `main` @ `37391294d62a4f76ee9e99849644682d0a9b08a4`)
  - plan + this log (docs/openclaw-mini-plan.md, docs/openclaw-mini-progress.md)
- No nix-config changes yet. No secrets added. mini untouched.

### Repo-pattern findings (mini / darwin)

- mini = nix-darwin aarch64; modules: `darwin-base`, `nixvim-complete`, `homebrew`,
  `homelab-service-apphost` (darwin Caddy catalog generator), `mini-jellyfin`, `_private/mini/*`.
- Only launchd unit today: `launchd.daemons.caddy` (features/mini-jellyfin/caddy-host.nix).
  `launchd.user.agents.<name>` (vendored `repos/nix-darwin/modules/launchd/default.nix` line 171)
  → `environment.userLaunchAgents` → `~primaryUser/Library/LaunchAgents`; `system.primaryUser =
  "jacob"` already set. First user-agent on any host if we proceed.
- mini's nixpkgs follows 26.05 (no pkgs-unstable specialArgs yet — Linux hosts pattern:
  `hosts/nixos.nix` line 10). openclaw: 26.05 = v2026.5.7 (stale), unstable = v2026.10.3.
- sops on mini configured (`_private/mini/sops.nix`; `secrets/mini.yaml` has only `example`) but
  **never exercised** — verify darwin secret paths/ownership when first consumed.
- No home-manager on mini. Feature pattern: `features/<name>/{complete,service|catalog,...}.nix`
  registering `flake.modules.darwin.<name>` (import-tree picks up files automatically).

### OpenClaw research (subagent `ses_e52b16b7effe2SzEMJJNOqkBzO`; sources: upstream docs, tag v2026.10.3)

- Foreground command for launchd: **`openclaw gateway run`** (invalid config → exit 78).
  `openclaw gateway install` manages its own LaunchAgent (label `ai.openclaw.gateway`) — we use
  nix-managed `launchd.user.agents` instead; then set **`OPENCLAW_SERVICE_REPAIR_POLICY=external`**
  so `openclaw doctor` won't fight Nix. Root LaunchDaemons unsupported upstream.
- Config: **`~/.openclaw/openclaw.json`**, JSON5, **strict schema** (unknown keys refuse start;
  `openclaw doctor --fix`). Overrides: `OPENCLAW_CONFIG_PATH`, `OPENCLAW_STATE_DIR`. Supports
  `$include` + `${VAR}` env substitution. State/creds/sessions in `~/.openclaw/`.
- Gateway: single port **18789**, default **loopback**, auth on by default
  (`OPENCLAW_GATEWAY_TOKEN`); serves WS control + OpenAI-compatible HTTP + Control UI at `/`.
- **Native MCP** in config `mcp.servers` (verified present at v2026.10.3): stdio/SSE/
  streamable-http, per-server `toolFilter: { include: [...] }` — this is how we enforce the
  read-only mail policy. mcporter NOT needed. CLI: `openclaw mcp add|doctor|probe|login`.
- Provider auth: `openclaw onboard` (OAuth for Anthropic/Codex, API keys), or env
  (`ANTHROPIC_API_KEY` etc.), `~/.openclaw/.env`, config `env.vars`, SecretRefs.
- Security: prompt-injection `knownVulnerabilities` in nixpkgs meta; sandboxing **off by
  default** (`agents.defaults.sandbox`); DM pairing + `channels.<ch>.allowFrom`; logs
  `~/Library/Logs/openclaw/`.
- Verify exact JSON5 schema against **bundled docs** after build:
  `result/lib/openclaw/docs/` (esp. `gateway/configuration.md`, `tools/mcp.md`,
  `platforms/mac/bundled-gateway.md`) — derivation copies `docs/` into `$libdir`.

### Kagi MCP research (subagent `ses_e52b11972ffeyXfzov5QsqXEcn`)

- **Hosted remote MCP confirmed**: `https://mcp.kagi.com/mcp`, streamable HTTP,
  `Authorization: Bearer <KAGI_API_KEY>` (key: https://kagi.com/api/keys; no OAuth yet).
- Tools: `kagi_search_fetch`, `kagi_extract` (fastgpt/summarizer removed upstream for now).
- Billing: separate pay-per-use API credits (Search $12/1k, Extract $4/1k) — NOT the consumer
  subscription. Local PyPI alternative (`uvx kagimcp`) exists; remote = lowest friction.
- Official org repo, actively maintained (bursts Oct 2026, v1.1.0).

### amotivv/protonmail-mcp research (subagent `ses_e52b13e98ffe3HHwr7Wfh0NK7v`)

- Confirmed **send-only** (single `send_email` tool, nodemailer → smtp.protonmail.ch, Bridge-
  generated SMTP password). Abandoned since 2025-03. Not on npm. **Dropped from plan.**
- Alternatives surveyed: `sethbang/proton-mail-mcp` (npm, Node 24+, full read/search/labels/
  send, Apr-2026), `mhbxyz/protonmail-mcp` (read-only hardened), `googlarz/proton-mail-bridge-
  client` (116 tools), `ichiburn/protonmail-mcp` (Go, SRP+TOTP direct-API, ToS-risky). No
  official Proton AG MCP server exists (as of Nov 2026).

### proton-mcp security audit (subagent `ses_e52a8f06effeC3NGNoeVdirqwt`)

Repo metadata red flags (pre-audit): created 2026-04-01, single push 3 min later, never updated;
brand-new owner account; 29 KB claiming "36 tools × 5 Proton suites"; no tags/releases/npm.
README admits: "Built by Scott Jorgensen and Jorgenclaw (AI agent) for jorgenclaw.ai".

**VERDICT: SUSPICIOUS — AI-generated slop + misleading claims; NO evidence of a credential-
stealing backdoor. Do not deploy as-is.**

Clean: no `eval`/`Function`/`atob`/hex/charcode obfuscation; no install hooks (`scripts` absent);
all ~84 lockfile entries `registry.npmjs.org` + sha512; no env harvesting; no FS scanning;
zero console/file writes; `execFile` with array args only; no session persistence.

Findings:

| Sev  | Location                                    | Finding                                                                                                                                                                                                                           |
| ---- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HIGH | `calendar-client.js:11-14`                  | Hardcoded author creds (`jorgenclaw`/`nanoclaw-cal`) Basic-authed over **http** to `127.0.0.1:5232` — Radicale CalDAV, **not Proton** (Proton Calendar has no CalDAV → module cannot work; leaks creds to anything on your :5232) |
| HIGH | `index.js:409-432,512-525`                  | Design-level prompt-injection exfil chain: `pass__get_item` (raw vault passwords) + `pass__get_totp` (live 2FA codes) + `mail__send_message`/`drive__upload` in one agent context                                                 |
| MED  | `vpn/vpn-client.js:27`                      | Only external URL: `https://ipinfo.io/json` (public-IP disclosure, no creds); "VPN status" = org-name regex, not Proton VPN                                                                                                       |
| MED  | `index.js:42-49` vs README/.env.example     | Code reads `PROTON_BRIDGE_USERNAME/_PASSWORD/_IMAP_HOST`; docs say `_USER/_PASS/_HOST` → README config silently fails (never tested)                                                                                              |
| MED  | `pass-client.js:64`                         | Vault password passed via `execFile` argv (visible in process list)                                                                                                                                                               |
| MED  | `package.json:11`                           | `"@modelcontextprotocol/sdk": "latest"` floating; `zod` imported but undeclared                                                                                                                                                   |
| LOW  | `imap-client.js:19`, `smtp-client.js:13,18` | `tls:false`, `rejectUnauthorized:false` — OK for localhost Bridge, but host is env/config-controllable                                                                                                                            |
| LOW  | `index.js:26-39`                            | Creds read from `~/.proton-mcp/bridge.json`                                                                                                                                                                                       |

Mail tool inventory (15 actual; Bridge IMAP): READ-ONLY `mail__get_unread`,
`mail__list_messages`, `mail__get_message`, `mail__search_messages`, `mail__get_thread`,
`mail__list_folders`, `mail__list_folder_messages`, `mail__get_attachments`; MUTATING
`mail__send_message`, `mail__reply_message`, `mail__forward_message`, `mail__delete_message`,
`mail__move_message`, `mail__mark_message`, `mail__star_message`. Plus Pass(9)/Drive(6)/
Calendar(5)/VPN(1) — all to be denied/removed for our use.

Audit recommendation (verbatim): "Do not give it your credentials as-is. If used at all: strip
`mail__send/reply/forward/delete/move`, deny all `pass__*` tools, fix the env-var mismatch,
remove calendar/vpn modules (facades), and pin the SDK version."

### Pending user decisions — **ALL RESOLVED in part 2 above** (build-first-party mail MCP w/

### env-whitelisted read+label; Bridge yes; OpenRouter; WebChat-only; auto-login yes;

### openclaw.plato-splunk.media phase-3 vhost + Technitium provisioning).

### Next actions for the implementing agent

Follow `docs/openclaw-mini-plan.md` §Implementation Steps (phases 1–3). Quick orientation:

1. Phase 1 first (gateway + Kagi; no dependency on the mail server): `pkgs-unstable` specialArgs
   in `hosts/mini.nix` → `features/openclaw/{complete,service}.nix` → sops keys (jacob runs
   sops; agent surfaces commands) → deploy on mini → port-assignments doc → commit `--no-verify`.
2. Before writing openclaw.json: build openclaw once and read `result/lib/openclaw/docs/`
   (esp. `gateway/configuration.md`, `tools/mcp.md`) — strict schema, exit 78 on unknown keys.
3. Phase 2 (`packages/proton-mail-mcp`): scaffold per blueprint; copy composition patterns from
   `homelab-server/src/main.ts`; MCP wiring from `repos/effect/packages/effect/test/ai/McpServer/`;
   policy-gated tool registration is the core security property — test it.
4. Phase 3: catalog.nix vhost + `catalogDns` entry (Technitium provisioning flows automatically
   via aedilis); verify resolution + vhost from the tailnet.
5. Housekeeping: `git add` new .nix/.ts files before nix eval; nix-hashes skill after yarn.lock
   changes; validation skill before commits; append progress entries here (newest first).

### Cost-control note

Research/audit subagents ran on `qwencloud-token-plan-personal/qwen3.8-flash`. Their session IDs
are listed above if follow-up questions are needed (e.g. re-ask the audit agent about a specific
file — it has the full repo in context).
