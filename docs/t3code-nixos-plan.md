# T3 Code on nixos (home-manager) with OpenCode as the driver — Feature Plan

Status: **PLANNED** (decisions recorded 2026-12-04: access = **Option A, Caddy mTLS vhost**;
policy = **OpenCode-only**)
Date: 2026-12-03
Related: [docs/service-consolidation/opencode.md](./service-consolidation/opencode.md),
[docs/port-assignments.md](./port-assignments.md), vendored source at `repos/t3code/` (tag `v0.1.8`)

---

## 1. What it is

[T3 Code](https://t3.codes) (pingdotgg/t3code, MIT) is an open-source **control plane for coding
agents**: a Node/WebSocket server (`t3` CLI) plus web, Electron desktop, and mobile clients. It is
not a harness itself — it drives agent CLIs already installed on the host. This plan adds T3 Code
to the **nixos workstation** (`jacob@nixos` home-manager config) with **OpenCode as the provider
(driver)**, reusing the existing, already-authenticated opencode installation.

Outcome: one always-on agent control plane on the workstation, reachable from the workstation
browser/desktop and (paired) devices on the tailnet, spawning opencode servers on demand with
jacob's existing provider credentials and model catalog.

## 2. Findings (corroborated against vendored source + pinned nixpkgs)

### 2.1 nixpkgs already packages it — at our exact pin

`pkgs/by-name/t3/t3code/` exists in the **pinned** `nixpkgs-unstable` rev
(`c5553051…`, the flake.lock pin), building upstream tag **v0.1.8**:

- `t3code-unwrapped` (source build: pnpm 12, nodejs 26, electron 44) produces **`t3`** (server
  CLI, `apps/server/dist/bin.mjs`) and **`t3code-desktop`** (Electron app; `mainProgram`), plus a
  `.desktop` item, shell completions, and icons.
- The `t3code` wrapper (`package.nix`) has per-driver override flags that put provider CLIs on the
  wrapped binaries' `PATH`: **`enableOpencode ? false`** ← the one we want, `enableCodex ? true`,
  `enableGit ? true`, `enableGitHub ? true` (gh), plus claude/cursor/gitlab/jujutsu/… (all
  default-off except codex/git/gh).
- The wrapper also bakes in homelab-friendly defaults: `T3CODE_CLOUDFLARED_PATH` → nixpkgs
  `cloudflared` (T3 Connect without runtime downloads), **`T3CODE_TELEMETRY_ENABLED=false`**
  (upstream has no off switch — nixpkgs opts out by default), `T3CODE_RESOURCE_MONITOR_PATH` →
  the Rust resource-monitor sidecar.

So: **no custom packaging needed** — `pkgs-unstable.t3code.override { enableOpencode = true; }`
is the whole driver wiring on the Nix side, and the `opencode` it injects is the _same_
`pkgs-unstable.opencode` (v2.1.4) that `programs.opencode` already installs.

### 2.2 How T3 drives OpenCode

From `repos/t3code/packages/provider-opencode/` and `docs/user/providers-opencode.md`:

- Requirements: OpenCode **≥ 1.14.19** (limited support) or **≥ 2.0.18** (full, via
  `@opencode-ai/sdk/v2`). Ours is 2.1.4 ✓. T3 probes the version itself.
- **Managed local server (default, Server URL empty):** T3 spawns `opencode serve` as a child
  process on 127.0.0.1 (`OpenCodeRuntime.ts`, tracked in `OpenCodeServerLedger`), using a
  password from provider settings, else `OPENCODE_SERVER_PASSWORD`, else a generated one.
  Startup **retries while the error is `databaseLocked`** (SQLITE_BUSY) — so it tolerates
  coexisting opencode servers sharing `~/.local/share/opencode`.
- **External server mode** (Server URL set): uses only the configured password. Caveat: when the
  URL matches a _local_ opencode background service (exact `127.0.0.1`/`[::1]` host/port), T3's
  update flow tries to **upgrade the CLI and restart that service** — both wrong under Nix
  (read-only store; lifecycle owned by systemd). → **Prefer managed local server; do NOT point T3
  at the existing `opencode-web` unit on 127.0.0.1:49375.**
- `OPENCODE_CONFIG_CONTENT` env var can override opencode config for spawned servers (escape
  hatch; not needed here).
- **Provider enablement is a one-time UI step** (Settings → Providers → OpenCode), stored in T3
  state under `~/.t3/userdata`. A managed policy can pin provider _fields_
  (`limits.providers.instances.opencode.binaryPath` etc.) and restrict `allowedDrivers`, but
  cannot _create_ the provider instance ("A default cannot add an entry").

### 2.3 Credentials need no extra wiring

Jacob's opencode auth lives in `programs.opencode.settings.providers` →
`~/.config/opencode/opencode.json`, with API keys as `{file:<sops-secret-path>}` placeholders
(modules/ai/ai-opencode/providers/*.nix + sops). Any opencode process running as jacob resolves
them at runtime. The T3-spawned `opencode serve` (child of jacob's user service) therefore picks
up the full provider/model catalog with **zero secret duplication**.

### 2.4 Server config surface (t3 serve)

From `repos/t3code/apps/server/src/cli/config.ts` + `docs/user/background-service.md`:

- Flags: `--port`, `--host`, `--base-dir`, `--lan`, `--no-browser`, `--mode`, `--tailscale-serve`.
- Env: `T3CODE_PORT` (**default 3773**, `apps/server/src/config.ts:29`), `T3CODE_HOST`,
  `T3CODE_HOME` (base dir; default `~/.t3`, runtime state under `userdata/`), `T3CODE_LAN`,
  `T3CODE_NO_BROWSER`, `T3CODE_LOG_LEVEL`, OTLP vars (`T3CODE_OTLP_*`), per-provider probe
  timeouts (`T3CODE_OPENCODE_PROBE_TIMEOUT_MS`).
- **`t3 service install` is the wrong lifecycle owner on Nix**: it writes its own systemd unit +
  launcher and manages self-updating `t3` downloads outside the store. The Nix way (also what
  upstream's own packaging notes say) is a home-manager `systemd.user.services` unit running
  **`t3 serve`** directly; updates ride `nix flake update` / rebuilds.
- Linux background operation needs **linger** — already enabled for jacob on nixos
  (`system-configs/nixos/system.nix:48`).
- Binding modes: loopback (default); `--lan` listens on **LAN + tailnet** addresses, gated by
  device **pairing** (`t3 pair` mints links without restart); T3 Connect (`t3 up --connect`)
  tunnels via cloudflared to app.t3.codes; `--tailscale-serve` registers a Tailscale Serve route.

### 2.5 Managed policy (optional hardening)

`docs/user/managed-policy.md`: Linux reads **`/etc/t3code/policy.json`** (NixOS
`environment.etc`). `schemaVersion` + `organization` required. Useful knobs:
`limits.providers.allowedDrivers = ["opencode"]`, `limits.providers.instances.opencode`
(pre-fill/lock `binaryPath`, env), `limits.telemetry = false`, `limits.updates.mode = "off"`
(Nix owns updates). **Traps:** the server **refuses to start** on an unparsable/unknown-key
policy (validate with `t3 policy check`); it reads the policy **only at startup**; and omitting
`remote` from `limits.clients` forces loopback-only — a `--lan` service then **refuses to start**
(if `clients` is set at all, it must include `"remote"`; omitting `clients` keeps normal
behavior).

### 2.6 Existing neighborhood on nixos

- `opencode-web` HM user service: `opencode serve --hostname 127.0.0.1 --port 49375 --service`,
  Caddy mTLS vhost `opencode.plato-splunk.media` (tailscale0-only), catalog entry — the exact
  idiom Option A mirrors for T3 (§3.1).
- Port **3773 is free** on nixos (docs/port-assignments.md).
- `home-configs/jacob-nixos.nix` imports `hm.opencode`; flake collects modules via `import-tree`
  over `nix-config/modules/`, so a new `nix-config/modules/ai/ai-t3code/` directory is picked up
  automatically (declare `flake.modules.homeManager.*` / `flake.modules.nixos.*`).

## 3. Design

```
phone / laptop browser (mTLS client cert)       workstation GUI / browser (optional)
        │  https://t3.plato-splunk.media                │  http://127.0.0.1:3773
        ▼  (tailnet :443)                                ▼
┌──────────────────────── nixos (jacob user session, linger) ───────────────────────┐
│  Caddy vhost (tailscale0-only :443, mTLS)  ──►  reverse_proxy 127.0.0.1:3773      │
│  systemd user unit: t3code.service  →  t3 serve --no-browser --port 3773          │
│        │ state: ~/.t3/userdata (sqlite, settings.json)                            │
│        │ policy (phase 3): /etc/t3code/policy.json                                │
│        ▼ spawns per workspace                                                     │
│  opencode serve (127.0.0.1, managed local server, ledger-tracked)                 │
│        │ reads ~/.config/opencode/opencode.json ({file:sops} keys)                │
│        ▼                                                                          │
│  provider APIs (QwenCloud / OpenRouter / …)                                       │
│                                                                                   │
│  (coexists) opencode-web.service :49375 ── Caddy mTLS vhost  [untouched]          │
└───────────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Access-mode options (decision point ①)

| Option                            | Mechanism                                                                                                                                      | Pros                                                                                                                                                                                        | Cons                                                                                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B — tailnet direct (fallback)     | `t3 serve --lan` + firewall rule opening :3773 on **tailscale0 only** (NixOS default-deny keeps it off the LAN even though t3 binds LAN addrs) | Supported upstream path (`docs/user/remote-access.md` "Pair over a LAN or private network"); pairing-gated; WireGuard-encrypted; zero new cert/DNS machinery; `t3 pair` works as documented | No mTLS/client-cert gate (pairing codes + T3 session auth instead); plain `http://` URLs (fine over tailnet)                                                                                               |
| **A — Caddy mTLS vhost (chosen)** | loopback bind + catalog entry `t3.plato-splunk.media` mirroring the opencode vhost (step-ca cert, mTLS trust pool, tailscale0-only :443)       | Matches homelab idiom exactly; device client-cert gate                                                                                                                                      | **Reverse proxy is not an upstream-supported topology**: pairing links, WebSocket origin checks (`EnvironmentAuth`), and absolute-URL generation need a smoke test; more moving parts (DNS, ACME, catalog) |
| C — T3 Connect                    | `t3 up --connect` (cloudflared tunnel → app.t3.codes; wrapper already pins nixpkgs cloudflared)                                                | Reachable off-tailnet (phone on cellular); no firewall/DNS work                                                                                                                             | Cloud relay dependency + T3 account; weakest privacy posture of the three                                                                                                                                  |

Recommendation was B; **decision (2026-12-04): Option A** — the Caddy mTLS vhost, mirroring the
opencode idiom exactly. Consequences:

- The phase-2 **reverse-proxy smoke test becomes the gate**: T3's pairing links, WebSocket
  origin/CSRF checks (`EnvironmentAuth`), and absolute-URL generation are not designed for a
  proxy. Caddy defaults are favorable (client `Host` is passed through unchanged; WS upgrades
  proxy automatically), but pairing + a live turn over the vhost must be verified before this is
  called done. **Documented fallback: Option B** (`--lan` + tailscale0-only :3773 rule) if the
  smoke test fails.
- The **T3 mobile app cannot present an mTLS client cert** — phone access goes through the
  mobile _browser_ (which can carry the device cert, same as the opencode vhost today), or T3
  Connect (Option C) stays available later as an opt-in mobile path without touching the vhost.
- Host prerequisites are already in place from the opencode work: nixos is an apphost,
  `services.caddy.useInternalCA = true`, and tailscale0 :80/:443 are open — a second vhost needs
  only the catalog entry + DNS record, no new firewall lines (3773 stays loopback-only).

### 3.2 Module layout (mirrors `modules/ai/ai-opencode/`)

```
nix-config/modules/ai/ai-t3code/
├── complete.nix   # flake.modules.homeManager.t3code (+ nixos.t3code aggregate)
├── program.nix    # package override + home.packages (t3 + t3code-desktop)
├── service.nix    # systemd.user.services.t3code (t3 serve, loopback)
├── catalog.nix    # (NixOS) homelab.catalog.t3code — mTLS vhost + tailnet DNS (phase 2)
└── policy.nix     # (NixOS) /etc/t3code/policy.json (phase 3)
```

No `caddy-host.nix` twin is needed: `services.caddy.useInternalCA` is already set on nixos by
`modules/ai/ai-opencode/caddy-host.nix`, and the tailscale0 :80/:443 openings are shared.

`program.nix` / `service.nix` sketch:

```nix
# program.nix
{ inputs, ... }:
{
  flake.modules.homeManager.t3code-program = { pkgs-unstable, ... }: {
    # Single source of truth for the package; service.nix references the same
    # override expression (identical derivation).
    home.packages = [
      (pkgs-unstable.t3code.override {
        enableOpencode = true;  # opencode on t3's PATH — the driver
        enableCodex = false;    # unused; keeps codex CLI out of the closure
        # git/gh stay at their true defaults (checkpoints + GitHub PR integration)
      })
    ];
  };
}
```

```nix
# service.nix
{ inputs, ... }:
{
  flake.modules.homeManager.t3code-service =
    { config, pkgs-unstable, ... }:
    let
      svc = config.constants.services.t3code; # port from service-registry.nix
      t3code = pkgs-unstable.t3code.override {
        enableOpencode = true;
        enableCodex = false;
      };
    in
    {
      systemd.user.services.t3code = {
        Unit.Description = "T3 Code agent control-plane server";
        Service = {
          # Loopback-only; the Caddy mTLS vhost (catalog.nix) is the network face.
          ExecStart = "${t3code}/bin/t3 serve --no-browser --host 127.0.0.1 --port ${toString svc.port}";
          Restart = "always";
          RestartSec = 5;
        };
        Install.WantedBy = [ "default.target" ];
      };
    };
}
```

Notes: `T3CODE_HOME` deliberately unset → default `~/.t3` (inside jacob's restic-backed home);
telemetry already off via the wrapper; `sd-switch` (already enabled) applies the new unit.

`catalog.nix` (phase 2) sketch — mirrors `modules/ai/ai-opencode/catalog.nix` exactly (same
mTLS gate, same tailnet scope, same DNS folding):

```nix
flake.modules.nixos.t3code-catalog = { config, ... }:
let
  c = config.constants;
  svc = c.services.t3code; # subdomain "t3", port 3773
in
{
  homelab.catalog.t3code = {
    subdomain = svc.subdomain; # fqdn t3.plato-splunk.media
    host = "nixos";

    backend.reverseProxy.port = svc.port; # → 127.0.0.1:3773 (loopback unit)

    tls = {
      cert.shared = { }; # Caddy-managed via internal step-ca (useInternalCA already set)
      gate.mtls.trustPoolFile = c.ca.rootCert; # alford-root; device client certs only
    };

    access.scope.tailnet = { }; # :443 on tailscale0 alone (already open for opencode)
    dns.tailnet = { };          # t3 A/AAAA → nixos tailnet addr, folded on aedilis

    managedBy = {
      caddy = true;
      firewall = true;
      dns = true;
    };
  };
};
```

`policy.nix` (phase 3) sketch — NixOS side (no firewall lines needed: :3773 never leaves
loopback, and the vhost's tailscale0 :443 opening is shared with opencode):

```nix
environment.etc."t3code/policy.json".text = builtins.toJSON {
  schemaVersion = 1;
  organization = "plato-splunk homelab";
  limits = {
    telemetry = false;
    updates.mode = "off";                      # Nix owns updates
    providers.allowedDrivers = [ "opencode" ]; # DECIDED: OpenCode-only
    providers.instances.opencode = {
      locked = false;                          # pre-fill, don't hard-lock
      binaryPath = "${pkgs-unstable.opencode}/bin/opencode";
    };
    # clients omitted on purpose: a clients list without "remote" suppresses pairing
    # links — browsers pairing through the vhost need them.
  };
};
```

### 3.3 Registry, docs, host wiring

| Change                                                                                                           | Where                                         |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `t3code = { subdomain = "t3"; domain/url; port = 3773; };` constants (near the opencode entry)                   | `nix-config/service-registry.nix`             |
| Nixos table row: `3773 \| T3 Code server \| TCP \| 127.0.0.1 \| t3 serve user service (behind Caddy mTLS vhost)` | `docs/port-assignments.md`                    |
| import `hm.t3code` (next to `hm.opencode`)                                                                       | `nix-config/home-configs/jacob-nixos.nix`     |
| import `nixos.t3code` (catalog + policy)                                                                         | `nix-config/system-configs/nixos/default.nix` |

### 3.4 Explicit non-goals

- No T3 on augustus/other hosts (workstation-only; the code + providers live on nixos).
- No replacement of `opencode-web` (:49375) or the TUI workflow — both keep running; T3's
  managed opencode servers coexist (same package version → no 1.x/2.x DB conversion race;
  SQLITE_BUSY is retried by T3).
- No use of `t3 service install`, `t3 update`, or the in-app updater (Nix owns lifecycle).
- No custom packaging or vendoring build — nixpkgs already builds v0.1.8 from source.

## 4. Phases

1. **Core (HM feature):** `ai-t3code/` modules (program + service), registry constants,
   `jacob-nixos.nix` import, port doc row. Deploy → loopback server runs → workstation-local
   first-run steps (§5.1–§5.4) against `http://127.0.0.1:3773`.
2. **Vhost (Option A — the gate):** `catalog.nix` entry + DNS record (deploy **aedilis first**
   so `t3.plato-splunk.media` resolves before the step-ca HTTP-01 challenge, same ordering note
   as opencode). Then the **reverse-proxy smoke test**: pairing through
   `https://t3.plato-splunk.media`, WebSocket streaming of a real turn, no origin/CSRF or
   absolute-URL breakage. **If the smoke test fails → documented fallback to Option B**
   (`--lan` + tailscale0-only :3773 rule; drop the catalog entry).
3. **Policy (decided):** `/etc/t3code/policy.json` via `policy.nix` — `allowedDrivers`
   `["opencode"]`, `updates.mode = "off"`, `telemetry = false`, opencode `binaryPath`
   pre-fill. Validate the generated JSON with `t3 policy check` in the same deploy; the server
   reads the policy only at startup, so restart `t3code.service` after rollout and confirm with
   `t3 policy show`.

## 5. One-time manual steps (post-deploy)

1. `systemctl --user status t3code` — active, listening on 127.0.0.1:3773.
2. Open the UI: workstation browser → `http://127.0.0.1:3773` (or launch `t3code-desktop`; it
   attaches to the running server). Complete first-run pairing.
3. **Settings → Providers → OpenCode → enable**; confirm it detects v2.1.4 (probe timeout
   knob if ever needed: `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`).
4. Add this repo as a project, start a thread, run one cheap turn; verify an `opencode serve`
   child appears and the turn streams.
5. Phase 2 (vhost): repeat pairing + a turn through `https://t3.plato-splunk.media` from a
   cert-carrying browser on another device — this is the smoke test. Phones use the **mobile
   browser** with the device client cert (the T3 mobile app cannot present mTLS certs; T3
   Connect remains an opt-in later path for app-based mobile access).

## 6. Verification

```sh
# (remember: git add new .nix files before flake evaluation)
nix build '.#homeConfigurations."jacob@nixos".activationPackage'
nix eval --raw '.#homeConfigurations."jacob@nixos".config.systemd.user.services.t3code.Service.ExecStart'
nix eval '.#nixosConfigurations.nixos.config.system.build.toplevel.drvPath'

# phase 2 — vhost renders (cert-less mTLS tls block + reverse_proxy 127.0.0.1:3773):
nix eval --raw '.#nixosConfigurations.nixos.config.services.caddy.virtualHosts."https://t3.plato-splunk.media".extraConfig'
# DNS record folded into the aedilis zone:
nix eval --json '.#nixosConfigurations.aedilis.config.services.technitium-server-complete.provision.ensureDnsRecords.zones' \
  | jq '.["plato-splunk-media"].records[] | select((.A.name // .AAAA.name) == "t3.plato-splunk.media")'

# phase 3 — policy JSON parses and passes upstream validation:
nix eval --raw '.#nixosConfigurations.nixos.config.environment.etc."t3code/policy.json".source'
nix build .#checks.x86_64-linux.formatting
```

Runtime: `t3 status`; `curl -s http://127.0.0.1:3773` responds locally while :3773 is
**unreachable from every non-loopback interface** (LAN _and_ tailnet — the vhost's :443 is the
only network face); pairing + one real opencode turn through the vhost; `t3 policy check` +
`t3 policy show` after phase 3.

## 7. Risks & mitigations

- **Reverse proxy is an unsupported topology (the phase-2 gate):** T3's pairing links,
  WebSocket origin/CSRF checks (`EnvironmentAuth`), and absolute-URL generation assume direct
  host:port access. Caddy defaults are favorable (client `Host` passes through unchanged; WS
  upgrades proxy automatically), but this must be smoke-tested before phase 2 is called done.
  **Fallback: Option B** (`t3 serve --lan` + tailscale0-only :3773 firewall rule) — fully
  supported upstream, one module edit away.
- **T3 mobile app + mTLS:** the native mobile app cannot present a step-ca client cert, so
  phone access is browser-based under Option A. If app-based mobile matters later, add T3
  Connect (`t3 up --connect`; the wrapper already pins nixpkgs `cloudflared`) as a parallel
  path — it coexists with the vhost.
- **Upstream churn (alpha-grade product, fast releases):** nixpkgs tracks it (0.1.2 → 0.1.8
  within weeks). On any nixpkgs bump that moves `t3code`, re-pin `repos/t3code` to the new tag
  (effect-services skill → "Keeping Vendored Submodules Up To Date").
- **Two opencode servers sharing `~/.local/share/opencode`:** T3 retries `databaseLocked`
  startup; both sides are the same package version. If flakiness ever shows: stop `opencode-web`
  while using T3, or give T3's opencode a separate config via `OPENCODE_CONFIG_CONTENT`.
- **Policy startup refusal:** a bad `/etc/t3code/policy.json` bricks server start — validate the
  generated JSON (`t3 policy check`) in the same deploy that adds it; unknown keys from a newer
  schema version must not be used while the package lags.
- **Closure size:** electron 44 + node 26 + pnpm-built app is heavy — acceptable on the
  workstation; nothing lands on servers.

## 8. Decisions

Resolved (2026-12-04):

1. **Access mode → A: Caddy mTLS vhost** (`t3.plato-splunk.media`, loopback backend), gated on
   the phase-2 reverse-proxy smoke test with Option B as the documented fallback.
2. **Provider scope → OpenCode-only** policy (`limits.providers.allowedDrivers = ["opencode"]`).

Defaults kept (flag before implementation if any is wrong):

3. **Port:** upstream default **3773**, recorded in `service-registry.nix` (loopback-only).
4. **Desktop app:** `home.packages` ships `t3code-desktop`; using it is optional — browser and
   mobile are first-class.
5. **Codex CLI dropped** from the t3 wrapper (`enableCodex = false`); git/gh stay (checkpoints,
   PR integration).
