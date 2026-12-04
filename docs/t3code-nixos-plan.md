# T3 Code on nixos (home-manager) with OpenCode as the driver — Feature Plan

Status: **PLANNED**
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
is the whole driver wiring on the Nix side, and the `opencode` it injects is the *same*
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
  URL matches a *local* opencode background service (exact `127.0.0.1`/`[::1]` host/port), T3's
  update flow tries to **upgrade the CLI and restart that service** — both wrong under Nix
  (read-only store; lifecycle owned by systemd). → **Prefer managed local server; do NOT point T3
  at the existing `opencode-web` unit on 127.0.0.1:49375.**
- `OPENCODE_CONFIG_CONTENT` env var can override opencode config for spawned servers (escape
  hatch; not needed here).
- **Provider enablement is a one-time UI step** (Settings → Providers → OpenCode), stored in T3
  state under `~/.t3/userdata`. A managed policy can pin provider *fields*
  (`limits.providers.instances.opencode.binaryPath` etc.) and restrict `allowedDrivers`, but
  cannot *create* the provider instance ("A default cannot add an entry").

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
  Caddy mTLS vhost `opencode.plato-splunk.media` (tailscale0-only), catalog entry — the idiom to
  mirror *if* we later want a vhost for T3 (§4 Option A).
- Port **3773 is free** on nixos (docs/port-assignments.md).
- `home-configs/jacob-nixos.nix` imports `hm.opencode`; flake collects modules via `import-tree`
  over `nix-config/modules/`, so a new `nix-config/modules/ai/ai-t3code/` directory is picked up
  automatically (declare `flake.modules.homeManager.*` / `flake.modules.nixos.*`).

## 3. Design

```
phone / laptop / workstation browser            workstation GUI (optional)
        │  http(s)://<nixos>:3773 (paired)              │
        ▼                                               ▼
┌──────────────────────── nixos (jacob user session, linger) ───────────────────────┐
│  systemd user unit: t3code.service  →  t3 serve --no-browser --port 3773 [--lan]  │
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

| Option | Mechanism | Pros | Cons |
| ------ | --------- | ---- | ---- |
| **B — tailnet direct (recommended v1)** | `t3 serve --lan` + firewall rule opening :3773 on **tailscale0 only** (NixOS default-deny keeps it off the LAN even though t3 binds LAN addrs) | Supported upstream path (`docs/user/remote-access.md` "Pair over a LAN or private network"); pairing-gated; WireGuard-encrypted; zero new cert/DNS machinery; `t3 pair` works as documented | No mTLS/client-cert gate (pairing codes + T3 session auth instead); plain `http://` URLs (fine over tailnet) |
| A — Caddy mTLS vhost | loopback bind + catalog entry `t3.plato-splunk.media` mirroring the opencode vhost (step-ca cert, mTLS trust pool, tailscale0-only :443) | Matches homelab idiom exactly; device client-cert gate | **Reverse proxy is not an upstream-supported topology**: pairing links, WebSocket origin checks (`EnvironmentAuth`), and absolute-URL generation need a smoke test; more moving parts (DNS, ACME, catalog) |
| C — T3 Connect | `t3 up --connect` (cloudflared tunnel → app.t3.codes; wrapper already pins nixpkgs cloudflared) | Reachable off-tailnet (phone on cellular); no firewall/DNS work | Cloud relay dependency + T3 account; weakest privacy posture of the three |

Recommendation: **B now**; revisit A only if the mTLS uniformity is worth the smoke-test risk;
C stays available ad-hoc (`t3 up --connect`) without config changes.

### 3.2 Module layout (mirrors `modules/ai/ai-opencode/`)

```
nix-config/modules/ai/ai-t3code/
├── complete.nix   # flake.modules.homeManager.t3code (+ nixos.t3code in phase 2/3)
├── program.nix    # package override + home.packages (t3 + t3code-desktop)
├── service.nix    # systemd.user.services.t3code (t3 serve)
└── policy.nix     # (phase 3, NixOS side) /etc/t3code/policy.json + tailscale0 firewall
```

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
          ExecStart = "${t3code}/bin/t3 serve --no-browser --port ${toString svc.port} --lan";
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

`policy.nix` (phase 3) sketch — NixOS side:

```nix
networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ cfgPort ];  # Option B gate
environment.etc."t3code/policy.json".text = builtins.toJSON {
  schemaVersion = 1;
  organization = "plato-splunk homelab";
  limits = {
    telemetry = false;
    updates.mode = "off";                     # Nix owns updates
    providers.allowedDrivers = [ "opencode" ]; # decision point ②
    providers.instances.opencode = {
      locked = false;                          # pre-fill, don't hard-lock
      binaryPath = "${pkgs-unstable.opencode}/bin/opencode";
    };
    # clients omitted on purpose: listing it without "remote" would break --lan startup
  };
};
```

### 3.3 Registry, docs, host wiring

| Change | Where |
| ------ | ----- |
| `t3code = { port = 3773; };` constant (near the opencode entry) | `nix-config/service-registry.nix` |
| Nixos table row: `3773 \| T3 Code server \| TCP \| tailscale0 (firewall) \| agent control plane, pairing-gated` | `docs/port-assignments.md` |
| import `hm.t3code` (next to `hm.opencode`) | `nix-config/home-configs/jacob-nixos.nix` |
| import `nixos.t3code` (phase 2 firewall / phase 3 policy) | `nix-config/system-configs/nixos/default.nix` |

### 3.4 Explicit non-goals

- No T3 on augustus/other hosts (workstation-only; the code + providers live on nixos).
- No replacement of `opencode-web` (:49375) or the TUI workflow — both keep running; T3's
  managed opencode servers coexist (same package version → no 1.x/2.x DB conversion race;
  SQLITE_BUSY is retried by T3).
- No use of `t3 service install`, `t3 update`, or the in-app updater (Nix owns lifecycle).
- No custom packaging or vendoring build — nixpkgs already builds v0.1.8 from source.

## 4. Phases

1. **Core (HM feature):** `ai-t3code/` modules (program + service), registry constant,
   `jacob-nixos.nix` import, port doc row. Deploy → unit runs → first-run manual steps (§5).
2. **Access + firewall (Option B):** tailscale0-only :3773 rule (feature `nixos.t3code` module
   or `system-configs/nixos/security.nix`), pair phone/laptop, verify LAN is blocked.
3. **Hardening (optional):** managed policy (`allowedDrivers`, `updates.mode=off`, binaryPath
   pre-fill), validated with `t3 policy check` before rollout. Re-evaluate Option A (Caddy mTLS
   vhost) here if desired, behind a reverse-proxy smoke test.

## 5. One-time manual steps (post-deploy)

1. `systemctl --user status t3code` — active, listening on :3773.
2. Open the UI: workstation browser → `http://127.0.0.1:3773` (or launch `t3code-desktop`; it
   attaches to the running server). Complete first-run pairing.
3. **Settings → Providers → OpenCode → enable**; confirm it detects v2.1.4 (probe timeout
   knob if ever needed: `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`).
4. Add this repo as a project, start a thread, run one cheap turn; verify an `opencode serve`
   child appears and the turn streams.
5. Other devices: `t3 pair` → open the link on the phone (T3 Code app / browser) over the
   tailnet.

## 6. Verification

```sh
# (remember: git add new .nix files before flake evaluation)
nix build '.#homeConfigurations."jacob@nixos".activationPackage'
nix eval --raw '.#homeConfigurations."jacob@nixos".config.systemd.user.services.t3code.Service.ExecStart'
nix eval '.#nixosConfigurations.nixos.config.system.build.toplevel.drvPath'   # phase 2/3 host eval
nix eval --json '.#nixosConfigurations.nixos.config.networking.firewall.interfaces.tailscale0.allowedTCPPorts'
nix build .#checks.x86_64-linux.formatting
```

Runtime: `t3 status`, `curl -s http://127.0.0.1:3773` (server responds), pairing flow, one real
opencode turn, `t3 policy show` (phase 3). LAN reachability check from a non-tailnet LAN host
must **fail**.

## 7. Risks & mitigations

- **Upstream churn (alpha-grade product, fast releases):** nixpkgs tracks it (0.1.2 → 0.1.8
  within weeks). On any nixpkgs bump that moves `t3code`, re-pin `repos/t3code` to the new tag
  (effect-services skill → "Keeping Vendored Submodules Up To Date").
- **Two opencode servers sharing `~/.local/share/opencode`:** T3 retries `databaseLocked`
  startup; both sides are the same package version. If flakiness ever shows: stop `opencode-web`
  while using T3, or give T3's opencode a separate config via `OPENCODE_CONFIG_CONTENT`.
- **Reverse proxy (Option A only):** unsupported topology for pairing/WS origins — smoke test
  before adopting; Option B avoids the question.
- **Policy startup refusal:** a bad `/etc/t3code/policy.json` bricks server start — validate the
  generated JSON (`t3 policy check`) in the same deploy that adds it; unknown keys from a newer
  schema version must not be used while the package lags.
- **Closure size:** electron 44 + node 26 + pnpm-built app is heavy — acceptable on the
  workstation; nothing lands on servers.
- **`--lan` binds LAN addresses:** NixOS default-deny + tailscale0-only rule keeps it
  tailnet-reachable only; verify from a LAN host (§6).

## 8. Decision points

1. **Access mode:** B (tailnet direct, recommended) vs A (Caddy mTLS vhost, needs smoke test) vs
   C (T3 Connect relay) — or B now, A as a later experiment.
2. **Provider scope in policy:** lock `allowedDrivers` to `["opencode"]`, or leave the policy
   provider list open (other CLIs like kiro are installed in the same home and could be enabled
   ad-hoc)?
3. **Port:** keep upstream default **3773** (recommended; recorded in the registry) vs a
   homelab-random high port.
4. **Desktop app:** `home.packages` ships `t3code-desktop` regardless; decide whether the GUI
   workflow is used or browser/mobile only.
5. **Codex CLI:** plan drops it from the t3 wrapper (`enableCodex = false`) since opencode is
   the driver — confirm.
