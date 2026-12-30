# MCP Servers Across the Agent Stacks

> The reusable pattern for declaring an MCP (Model Context Protocol) server for the
> homelab's three agent stacks. **Adding a server = follow §4 verbatim.** The
> 1Password integration (`docs/1password-agent-integration.md`) is the first worked
> example; the Grafana MCP server (`docs/grafana-mcp.md`) is the second — a local
> stdio server with a sops-delivered service-account token, exercised on all three
> stacks; the GitHub author-role server (`docs/github-mcp.md`) is the third —
> workstation-only (opencode/t3code; openclaw deliberately not wired), with a
> least-privilege `--tools` wrapper and a pathExists-gated sops PAT; the GitGuardian
> incident-triage server (`docs/gitguardian-mcp.md`) is the fourth — workstation-only
> like GitHub, built from upstream source via its own `uv.lock` (not in nixpkgs), with
> a scope-fenced PAT and read-allow/triage-write-ask permission rules; the UniFi
> Network+Protect pair (`docs/unifi-mcp.md`) is the fifth — workstation-only, HARD
> READ-ONLY at the server (`UNIFI_<SERVER>_READ_ONLY`), two servers from one uv.lock
> wheelhouse, for UniFi-log ↔ Grafana-RADIUS correlation; and the notification
> server (`docs/notification-mcp.md`) is the sixth — a first-party Effect workspace
> package (the `proton-mail-mcp` packaging path) exposing one `notify` tool that
> pages the owner's phone via Pushover, wired workstation-only like
> GitHub/GitGuardian and **allowed** (not ask-gated) so it can announce an
> imminent permission card.

## 1. The three stacks

Each stack has its OWN config format and its OWN Nix entry point. There is no single
shared MCP file — the "pattern" is a convention plus one declaration per relevant stack.

| Stack        | Host  | Runs as              | Config mechanism                                                                    | Nix entry point                                       | Format                     |
| ------------ | ----- | -------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------- |
| **openclaw** | mini  | jacob (launchd)      | Nix-rendered read-only BASE `mcp.json5`, `$include`d by `~/.openclaw/openclaw.json` | `modules/ai/ai-openclaw/service.nix` (`openclawBase`) | JSON5, `servers.<name>`    |
| **opencode** | nixos | jacob (HM)           | `~/.config/opencode/opencode.json` `mcp.servers`                                    | `modules/ai/ai-opencode/mcp.nix`                      | JSON, `mcp.servers.<name>` |
| **t3code**   | nixos | jacob (systemd user) | **inherits opencode** — no separate declaration                                     | (none — see §3)                                       | (opencode's)               |

**Key consequence:** a server you want on BOTH mini and the workstation must be declared
TWICE (once in openclaw's `mcp.json5`, once in opencode's `mcp.nix`) — the two configs
are unrelated. A workstation-only server is declared once (opencode), and t3code gets it
for free.

## 2. Transports (both stacks)

- **Local / stdio** — a command the agent spawns as a child process. Fields:
  `command` (openclaw: string; opencode: **list** `[bin, arg, …]`), optional `env` /
  `environment`, optional `cwd`. Use an absolute Nix store path (`${pkg}/bin/…`) so the
  agent's PATH never matters.
- **Remote / HTTP(SSE)** — a URL the agent connects to. Fields: `url`, `transport`
  (openclaw: `"streamable-http"` etc.; opencode: implied by `type = "remote"`),
  `headers` (e.g. `Authorization: "Bearer ${TOKEN}"`). opencode's remote form is
  `{ type = "remote"; url = …; headers = { … }; }`.

## 3. t3code inherits opencode (verified)

T3 Code's opencode driver spawns `opencode serve` with `extendEnv: true` and **no**
custom environment
(`repos/t3code` v0.1.8 → `packages/provider-opencode/src/server/OpenCodeRuntime.ts`:
`env: { OPENCODE_SERVER_PASSWORD?, OPENCODE_CONFIG_CONTENT? }, extendEnv:
input.environment === undefined`). The spawned opencode therefore reads jacob's
`~/.config/opencode/opencode.json` — the exact file `modules/ai/ai-opencode/mcp.nix`
writes — and picks up every `mcp.servers` entry.

**Do not** add a T3-side MCP declaration. **Do** keep T3's provider settings
`environment` / `shadowHomePath` EMPTY (a custom environment flips `extendEnv` to false
and breaks inheritance). Note also that T3 has its OWN separate 1Password integration
for T3's stored _credentials_ (`repos/t3code` → `packages/secret-provider-onepassword`,
Settings → Secrets, reads via the `op` CLI on the server machine) — that is unrelated to
MCP servers and needs no Nix wiring.

## 4. Adding a new MCP server — step by step

### 4.1 Package the server (only if it needs one)

- **Remote server (URL):** nothing to package. Skip to 4.2.
- **Local server already in nixpkgs:** reference `pkgs.<name>` directly.
- **Local server that is a first-party TS workspace package:** follow
  `modules/ai/ai-openclaw/mail-mcp-package.nix` (nix-filter → `fetchYarnBerryDeps`
  shared lockfile → rolldown bundle → node wrapper), registered as
  `flake.packages.<system>.<name>`.
- **Local server that is a native binary or an npm artifact:** follow
  `modules/ai/mcp-1password/package.nix`:
  - native binary that needs patching (the 1Password desktop-app relay): `runCommand` +
    `patchelf --set-interpreter/--set-rpath`;
  - npm artifact (the SA-token server): `buildNpmPackage` with a VENDORED prod-only
    `package-lock.json` AND a VENDORED devDeps-stripped `package.json` (the tarball ships
    neither a lockfile nor a prod-only manifest). Stripping devDeps from BOTH keeps the
    deps FOD free of platform-specific optional deps (lightningcss/fsevents/…-darwin-arm64),
    so ONE `npmDepsHash` is valid on x86_64-linux AND aarch64-darwin. `dontNpmBuild` (dist
    ships prebuilt) + `dontNpmPrune` (prod-only lock) + `npmInstallFlags = ["--omit=dev"
    "--legacy-peer-deps"]` (legacy-peer-deps stops npm chasing an optional peer the
    prod-only cache never fetched → ENOTCACHED).

  Flake packages under `nix-config/modules/**` are auto-registered by
  `import-tree ./nix-config/modules` in `flake.nix` — no `flake.nix` edit needed. `git
  add` new `.nix`/`.json` files BEFORE `nix build`/`nix eval` (flake evaluates the git
  tree). Refresh an npm hash via the fakeHash flow (see `nix-hashes` skill).

### 4.2 Declare for opencode (workstation) — `modules/ai/ai-opencode/mcp.nix`

Add an entry under `programs.opencode.settings.mcp.servers` (native form; verified
against `repos/opencode` v2.1.4 `packages/schema/src/mcp.ts`):

```nix
programs.opencode.settings.mcp.servers = {
  "1password" = {
    type = "local";
    command = [ "${onepasswordMcp}/bin/1password-mcp" ]; # local: LIST of argv
    # environment = { FOO = "bar"; };                    # local only, plain strings
  };
  # Remote-form example: Grafana's BUILT-IN /api/mcp endpoint. NOT how the
  # homelab's grafana server is wired — we run standalone mcp-grafana over
  # stdio with a wrapper instead (why: docs/grafana-mcp.md §2). This block
  # stays as the canonical shape for a future remote server.
  # "grafana" = {
  #   type = "remote";
  #   url = "https://grafana.plato-splunk.media/api/mcp";
  #   headers = { Authorization = "Bearer {env:GRAFANA_TOKEN}"; };
  # };
};
```

- The module already imports `inputs` and reads `pkgs.stdenv.hostPlatform.system` to pick
  the right flake package; add your package to the `let` the same way.
- Only import the opencode aggregate (`hm.opencode`) on hosts that can actually run the
  server. The 1Password relay needs the desktop app, so `hm.opencode`'s `mcp.nix` is
  workstation-only by construction (only `jacob@nixos` imports `hm.opencode`).
- Secret values: opencode substitutes `{env:VAR}` from the process env and `{file:/path}`
  from a file at spawn. NEVER inline a secret in this file (it lands in the world-readable
  store `opencode.json`). On the workstation, source `{file:…}` from a home-manager sops
  secret, or `{env:…}` from the user's environment.

### 4.3 Declare for openclaw (mini) — `modules/ai/ai-openclaw/service.nix`

Add a `servers.<name>` block inside the `openclawBase` `mcp.json5` heredoc. Two cases:

- **No secret / non-secret env:** add the block unconditionally (like `kagi`'s URL or
  `protonmail`'s stdio entry).
- **Needs a secret that isn't provisioned yet:** GATE it behind a `let` flag so mini keeps
  booting until the secret exists (sops-nix FAILS ACTIVATION on a declared secret whose
  key is missing from the yaml). This is exactly the 1Password pattern:

```nix
# in the let block:
onepasswordMcpEnabled = false; # flip to true AFTER the sops key exists
onepasswordMcpSa = inputs.self.packages.aarch64-darwin.onepassword-mcp-sa;
indent4 = s: lib.concatMapStringsSep "\n" (l: if l == "" then l else "    " + l) (lib.splitString "\n" s);
onepasswordMcpJson5 = lib.optionalString onepasswordMcpEnabled (indent4 ''
  "1password": {
    command: "${onepasswordMcpSa}/bin/1password-mcp",
    env: { OP_SERVICE_ACCOUNT_TOKEN: "''${OP_SERVICE_ACCOUNT_TOKEN}", /* … */ },
    toolFilter: { include: [ /* least-privilege tool allowlist */ ] },
  },
'');

# in the mcp.json5 heredoc, after the last always-on server:
#   ${onepasswordMcpJson5}
# in secretNames:  ++ lib.optional onepasswordMcpEnabled "op_service_account_token"
# in the wrapper:  ${lib.optionalString onepasswordMcpEnabled ''export OP_SERVICE_ACCOUNT_TOKEN="$(cat "${secretPath "op_service_account_token"}")"''}
# in systemPackages: ++ lib.optional onepasswordMcpEnabled onepasswordMcpSa
```

Mechanics that MUST hold (all true for the 1Password block):

- **`indent4`** re-indents the gated block to line up with its siblings — Nix strips a
  nested `''…''` literal's common indent and splices the result verbatim, so without it
  the block renders at column 0.
- **`''${VAR}`** (double-single-quote) escapes Nix interpolation so the literal `${VAR}`
  survives into the JSON5; openclaw resolves it from the gateway process env at read time.
- The secret value flows **sops → wrapper `export` → `${VAR}` substitution**, never
  through the store. Declare the secret in `modules/ai/ai-openclaw/secretspec.toml` and
  (when provisioned) add the key to `modules/ai/ai-openclaw/secrets/mini.yaml`.
- **`toolFilter.include`** = least-privilege allowlist. For an autonomous gateway, exclude
  value-revealing and destructive tools (see the 1Password block's comment).
- The base is STRICT JSON5 (`//` comments only, never `#`; unknown keys = exit 78). A base
  change redeploys via the restart tie (base path is embedded in the wrapper → launchd
  reload). See `.opencode/skills/adding-openclaw-skills`.

### 4.4 t3code

Nothing to do — it inherits opencode (§3). If the server is remote/HTTP and t3 must reach
it too, it already does through the inherited opencode config.

## 5. Validation

```sh
# workstation opencode config renders with your server:
nix build '.#homeConfigurations.jacob@nixos.config.xdg.configFile."opencode/opencode.json".source' \
  --no-link --print-out-paths | xargs jq '.mcp'

# mini openclaw base is valid JSON5 (extract buildCommand, run it, parse with a JSON5 parser):
nix derivation show '.#darwinConfigurations.mini.config.environment.etc."openclaw/base".source' \
  | nix shell nixpkgs#jq --command sh -c 'jq -r ".derivations[].env.buildCommand"' > /tmp/opencode/ob.sh
mkdir -p /tmp/opencode/ob && out=/tmp/opencode/ob bash /tmp/opencode/ob.sh
# parse /tmp/opencode/ob/*.json5 (python3Packages.json5, or `json5` via npm)

# host configs still evaluate:
nix eval .#darwinConfigurations.mini.config.system.build.toplevel.drvPath
nix eval '.#homeConfigurations.jacob@nixos.config.home.activationPackage.drvPath'

# a local server binary actually speaks MCP (stdio handshake):
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  | timeout 15 <pkg>/bin/<server>
```

Then run the repo gates (`nix build .#checks.x86_64-linux.formatting`, `yarn lint` /
`yarn typecheck` if TS changed — see the `validation` skill).

## 6. Deploy

- **opencode/t3code (workstation):** `home-manager switch --flake ~/git/homelab#jacob@nixos`
  (or the host's `nixos-rebuild` if the HM config is applied through it). opencode picks up
  the new `opencode.json` on next start; T3's opencode driver picks it up on the next
  `opencode serve` spawn.
- **openclaw (mini):** `darwin-rebuild switch --flake ~/git/homelab#mini` on mini. The base
  change flips the wrapper hash → launchd reloads the gateway → it re-resolves the
  `$include`d `mcp.json5`.

## 7. Worked examples

- **1Password:** `modules/ai/mcp-1password/` (packages) + `modules/ai/ai-opencode/mcp.nix`
  (opencode) + the gated block in `modules/ai/ai-openclaw/service.nix` (openclaw) + t3
  inheritance. Full runbook and owner steps: `docs/1password-agent-integration.md`.
- **Grafana (read-only diagnosis):** `modules/ai/mcp-grafana/` (wrapper package +
  secretspec) + a pathExists-gated entry in `modules/ai/ai-opencode/mcp.nix` (opencode,
  secret via HM sops → `environment.GRAFANA_TOKEN_FILE`) + the gated `grafanaMcpJson5`
  block in `modules/ai/ai-openclaw/service.nix` (openclaw, token via wrapper export →
  `${VAR}` substitution) + t3 inheritance. Full runbook and owner steps:
  `docs/grafana-mcp.md`.
- **GitHub (author-role PR lifecycle):** `modules/ai/mcp-github/` (wrapper package with
  the baked-in `--tools` allowlist + secretspec) + a pathExists-gated entry in
  `modules/ai/ai-opencode/mcp.nix` (opencode, PAT via HM sops →
  `environment.GITHUB_PAT_FILE`; the wrapper exports the VALUE into the server child's
  env — upstream has no `_FILE` form) + t3 inheritance. openclaw deliberately NOT wired
  (mini's agent does not open PRs — plan §5.3 of `docs/agentic-cicd-plan.md`). Full
  runbook and owner steps: `docs/github-mcp.md`.
- **Planka (ticket management):** first-party Effect-TS package `packages/planka-mcp`
  (packaged by `modules/ai/mcp-planka/package.nix` + secretspec) exposing read + write board/task/
  comment/claim tools over Planka's REST API with `X-Api-Key`. Workstation: pathExists-gated entry
  in `modules/ai/ai-opencode/mcp.nix` (`PLANKA_API_KEY_FILE` from sops); T3 inherits. OpenClaw:
  gated `plankaMcpJson5` block + `plankaMcpEnabled`/`secretNames`/wrapper export in
  `modules/ai/ai-openclaw/service.nix` (`PLANKA_API_KEY_FILE` path only). Permissions:
  `planka_*` catch-all ask + read allows in `modules/ai/ai-opencode/permissions.nix`. Requires
  Planka 2.1.0 (API keys; last Community OIDC release). Full runbook/provisioning/triggers:
  `docs/planka-mcp.md`.
- **GitGuardian (required-check false-positive triage):** `modules/ai/mcp-gitguardian/`
  (builds upstream ggmcp from its own `uv.lock` via a wheelhouse FOD — not in nixpkgs,
  not on PyPI — plus the token-resolving/headless wrapper + secretspec) + a
  pathExists-gated entry in `modules/ai/ai-opencode/mcp.nix` (opencode, PAT via HM sops
  → `environment.GITGUARDIAN_TOKEN_FILE`; the wrapper exports the VALUE and bakes in
  `ENABLE_LOCAL_OAUTH=false` — upstream defaults to an interactive browser login) +
  read-allow/triage-write-ask rules in `modules/ai/ai-opencode/permissions.nix` (MCP
  tools gate as action `<server>_<tool>`, findLast semantics — catch-all ask FIRST,
  read allows after) + t3 inheritance. openclaw deliberately NOT wired (mini's agent
  does not triage incidents). Full runbook and owner steps: `docs/gitguardian-mcp.md`.
