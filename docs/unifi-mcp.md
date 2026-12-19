# UniFi MCP Servers (Network + Protect) — Runbook

Read-only UniFi Network + Protect MCP servers for the workstation agent stacks, built so
agents can **correlate UniFi network and Protect logs with Grafana RADIUS logs** when
diagnosing connectivity and authentication issues.

- Upstream: [sirkirby/unifi-mcp](https://github.com/sirkirby/unifi-mcp), rev
  `8c3cca18bf187a410b3181cf7b6809f2d3034f12` (main, 2026-12-14), vendored at
  `repos/unifi-mcp` (pin in `repos/reference-repos.json`).
- Packages: `unifi-network-mcp` 0.58.0, `unifi-protect-mcp` 0.19.0.
- Nix module: `nix-config/modules/ai/mcp-unifi/package.nix`.
- Wiring: `nix-config/modules/ai/ai-opencode/mcp.nix`; permission rules in
  `nix-config/modules/ai/ai-opencode/permissions.nix`.
- Pattern: `docs/mcp-servers.md` §4 (local stdio server + sops-delivered credentials).

## 1. Motivation

A RADIUS authentication failure (Grafana/FreeRADIUS logs on augustus) usually has a
network-side cause: a client on the wrong VLAN, an AP losing the client mid-association, a
blocked client, a firewall policy, or a Protect camera/device saturating a link. The two
servers give the agent the UniFi half of that picture as native tool calls, so one session
can join `list_clients` / `get_client_sessions` / `list_events` / `get_traffic_flows`
(Network) and `list_cameras` / `list_events` / `search_detections` (Protect) against the
Grafana MCP server's Loki/Prometheus queries — instead of the user copy-pasting console
screens.

## 2. Read-only posture (why, and how many fences)

The servers are **hard read-only**, enforced in three independent layers, ALL pinned by the
launcher scripts and **not overridable** from `opencode.json` or the ambient environment:

| Layer                    | Setting                                                                               | Source of truth                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Native read-only gate | `UNIFI_NETWORK_READ_ONLY=true`, `UNIFI_PROTECT_READ_ONLY=true`                        | `repos/unifi-mcp` → `packages/unifi-core/src/unifi_core/policy_gate.py`: _"Read-only mode denies every non-read action, whatever the policy gates say."_ |
| 2. Global policy gates   | `UNIFI_POLICY_CREATE=false`, `UNIFI_POLICY_UPDATE=false`, `UNIFI_POLICY_DELETE=false` | same module — three-level `UNIFI_POLICY_<ACTION>` / `_<SERVER>_<ACTION>` / `_<SERVER>_<CATEGORY>_<ACTION>` hierarchy                                     |
| 3. No auto-confirm       | `UNIFI_TOOL_PERMISSION_MODE=confirm` exported, `UNIFI_AUTO_CONFIRM` unset             | same module — a mutation that somehow reached the preview stage could never auto-confirm                                                                 |

On top of that, opencode's own permission rules keep every non-allowlisted tool behind the
human ask gate (see §7). Layer 1 is the real fence: it refuses at call time regardless of
what any policy variable says.

**Why read-only at all:** the diagnosis loop needs reads only. Write capability on a live
network console (firewall policies, WLANs, client blocking, port profiles) is exactly the
class of action that must never ride an unattended agent call — and the RADIUS-correlation
workflow gains nothing from it.

**Security properties verified by the Controller (2026-12-14):**

- **Native read-only enforcement** in the vendored source (`policy_gate.py`), as above.
- **No telemetry.** The `network` and `protect` apps talk only to the configured console
  (`unifi-core`). `api.ui.com` (the UniFi cloud) appears only in the **sitemanager** app,
  which is NOT packaged or deployed.
- **No subprocess / eval / exec** in the network/protect production code paths.
- **TLS:** certificate pinning is _available_ (`UNIFI_<SERVER>_SSL_FINGERPRINT`) but not
  needed here — the owner console presents a Let's Encrypt certificate, so plain
  verification (`UNIFI_<SERVER>_VERIFY_SSL=true`) is correct.

## 3. Environment surface

Set by the launcher (defaults, all overridable except the read-only block):

| Variable                                                | Default                            | Notes                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNIFI_NETWORK_HOST`                                    | `https://unifi.plato-splunk.media` | Owner console. **Gateway fallback:** set this to the console's LAN address (e.g. `https://192.168.1.1`) when DNS for the public name is unavailable — e.g. `UNIFI_NETWORK_HOST=https://192.168.1.1`, `UNIFI_PROTECT_HOST=…`. Nothing is hardcoded beyond the default.                                     |
| `UNIFI_PROTECT_HOST`                                    | same as Network                    | Usually the same console.                                                                                                                                                                                                                                                                                 |
| `UNIFI_NETWORK_VERIFY_SSL` / `UNIFI_PROTECT_VERIFY_SSL` | `true`                             | Flip to `false` only for a lab console with a self-signed certificate.                                                                                                                                                                                                                                    |
| `UNIFI_NETWORK_SITE`                                    | `default`                          | Protect has no site concept.                                                                                                                                                                                                                                                                              |
| `UNIFI_NETWORK_USERNAME_FILE` / `_PASSWORD_FILE`        | sops paths                         | Provided by `opencode.json`; the launcher falls back to `~/.config/sops-nix/secrets/unifi_<server>_{username,password}` for manual runs. `_PASSWORD_FILE` is handed to upstream (it reads the file itself — `docs/credential-providers.md`), so the password value never enters the server's environment. |
| `UNIFI_PROTECT_USERNAME_FILE` / `_PASSWORD_FILE`        | sops paths                         | Same.                                                                                                                                                                                                                                                                                                     |
| Tool registration                                       | lazy (upstream default)            | `UNIFI_TOOL_REGISTRATION_MODE` is left unset — lazy loading keeps 223 + 72 tools out of the prompt until requested; the `*_tool_index` / `*_load_tools` meta-tools stay ask-gated (§7).                                                                                                                   |

Pinned by the launcher and **not** overridable (the read-only block): the three policy
`false` values, both `UNIFI_<SERVER>_READ_ONLY`, `UNIFI_TOOL_PERMISSION_MODE=confirm`.
The launcher also `unset`s `UNIFI_AUTO_CONFIRM`, `UNIFI_<SERVER>_TOOL_PERMISSION_MODE`,
`UNIFI_MCP_PORT` and `UNIFI_MCP_HTTP_ENABLED` so an ambient value can neither widen the
tool surface nor move the server off stdio onto a listening HTTP socket.

## 4. Owner manual steps (in order)

### 4.1 UniFi console accounts

Create **dedicated local-admin accounts** on the console — do NOT reuse the owner's account
(least privilege: the agent's credential should be revocable and its actions attributable).

1. Console → **Settings → Admins & Users → Add Admin → "Add Existing Local User"**
   (UniFi OS ≥ 4.x; older firmware: **Settings → Admins**).
2. **Network admin:** username `mcp-readonly`, role **Viewer** (read-only). This is enough
   for every Network read tool.
3. **Protect admin:** the same local user can be granted Protect access; role **Viewer** /
   standard local admin. See §5 for why SuperAdmin is NOT wanted.
4. Set strong passwords (store them in the vault, not in this doc).

### 4.2 Workstation secret (owner only — agents never run sops or see the value)

```sh
mkdir -p nix-config/modules/ai/mcp-unifi/secrets
sops nix-config/modules/ai/mcp-unifi/secrets/nixos.yaml
# the root .sops.yaml creation rule (secrets/<dir>/<file>.yaml) already covers
# this path — it encrypts to all host age keys on save.
# add these four keys (flat, lowercase — match secretspec verbatim):
#   unifi_network_username: "mcp-readonly"
#   unifi_network_password: "<paste>"
#   unifi_protect_username: "mcp-readonly"
#   unifi_protect_password: "<paste>"
git add nix-config/modules/ai/mcp-unifi/secrets/nixos.yaml && git commit  # ciphertext only
```

> **QUOTE every value.** sops stores unquoted all-digit strings as `type:int` and
> sops-install-secrets rejects non-string values — this has bitten the repo twice
> (`docs/yubikey-client-cert-runbook.md`). Passwords are frequently alphanumeric-with-digits;
> quote regardless (house rule).

Committing the file OPENS the `pathExists` gate: the next `home-manager switch` declares
the four HM sops secrets and adds `unifi-network` + `unifi-protect` to
`~/.config/opencode/opencode.json`. Before that, everything evaluates green and both servers
are simply absent.

### 4.3 1Password recovery backup

Per `docs/1password-agent-integration.md` §4 conventions — value via stdin so it never hits
shell history:

```sh
printf '%s' "$PASSWORD" | op item create --category 'Secure Note' \
  --title 'secretspec/homelab/nixos/unifi_network_password' notesPlain=-
```

Repeat for the other three keys.

### 4.4 Deploy

```sh
home-manager switch --flake ~/git/homelab#jacob@nixos
```

Workstation only — no fleet host is touched by this feature (mini is not wired). opencode
picks up the new `opencode.json` on next start; T3's opencode driver on the next
`opencode serve` spawn (or T3 **Settings → Providers → Refresh provider status**).

## 5. Protect caveat — Alarm Manager v2 needs SuperAdmin

Upstream's **Alarm Manager v2** tools (`protect_alarm_*`) require a **SuperAdmin** account
and will return **403** for a standard local admin. That is expected and intentional here:

- We deliberately provision a **standard local admin** (§4.1), not SuperAdmin.
- The RADIUS-correlation workflow does not need alarm-rule management.
- The tools surface an **actionable error** (403 naming permissions), not a silent empty
  result — if a future workflow needs them, that is an explicit decision to widen the
  account, not an accident.
- **Basic Protect reads work fine with a standard local admin:** `protect_list_cameras`,
  `protect_list_events`, `protect_get_event`, `protect_recent_events`,
  `protect_search_detections`, `protect_list_sensors`, `protect_get_health`, etc.

## 6. Verification

### 6.1 Stdio smoke (works pre-provisioning with placeholder credential files)

```sh
printf 'user\n' > /tmp/opencode/unifi-user
printf 'pass\n' > /tmp/opencode/unifi-pass
UNIFI_NETWORK_USERNAME_FILE=/tmp/opencode/unifi-user \
UNIFI_NETWORK_PASSWORD_FILE=/tmp/opencode/unifi-pass \
  nix run .#mcp-unifi-network -- --help
# expect the launcher to start the server (it exits non-zero only with no creds at all)
```

A full `initialize`/`tools/list` handshake needs a reachable console; run that from the
workstation after §4.4.

### 6.2 Read-only fence proof (the important one)

With valid credentials, ask the agent to call a write tool through the meta-tool, e.g.
`unifi_execute` with `unifi_create_wlan` — the server must refuse with the read-only error
from `policy_gate.py` naming `UNIFI_NETWORK_READ_ONLY`. That refusal, not the permission
rules, is the guarantee.

### 6.3 Rendered config

```sh
nix eval .#homeConfigurations."jacob@nixos".config.programs.opencode.settings.mcp.servers \
  --apply builtins.attrNames
# verified 2026-12-14 (pre-provisioning): ["1password","github","grafana"]
# after §4.2's file is committed: + "unifi-network", "unifi-protect"
```

## 7. Tool inventory and permissions

Upstream registers **223 Network** + **72 Protect** tools (verified against the pinned
`tools_manifest.json`, 2026-12-14). opencode gates every MCP tool call through
`Permission.assert` with action `<server>_<tool>`, and evaluation is `findLast` (last match
wins) — so the catch-alls come FIRST and the read allows AFTER, exactly like the GitGuardian
lane (`repos/opencode` `packages/core/src/permission.ts`).

- **Catch-all ask:** `unifi_*`, `protect_*` — every tool asks unless later allowed.
- **Allowed reads:** the diagnosis surface in
  `nix-config/modules/ai/ai-opencode/permissions.nix` (`allowUnifiReads`) — inventory,
  events/alarms, traffic flows, DPI, stats, client sessions, plus both tool indexes.
- **Deliberately NOT allowlisted** (ask, and server-refused where they are writes):
  - all create/update/delete/set/toggle/rename/reorder/reboot/upgrade/trigger/block/
    unblock/forget/adopt/archive/revoke/power-cycle/locate tools;
  - `*_get_support_bundle` — bulk state bundle, broad surface;
  - `unifi_execute` / `unifi_batch` / `unifi_load_tools` / `protect_execute` /
    `protect_batch` / `protect_load_tools` — lazy-mode meta-tools that dispatch **arbitrary
    tools by name**, so allowing them would bypass the per-tool allowlist entirely.

Three independent fences therefore apply to any write attempt: the server's read-only gate
(layer 1), the policy gates (layer 2), and the opencode ask gate (§7).

## 8. Bumping

1. Update the per-app `version` + PyPI wheel URL/hash and the `wheelsHash` in
   `nix-config/modules/ai/mcp-unifi/package.nix` (`apps` table) with the fakeHash flow.
2. Re-verify tool names in `permissions.nix` against the new `tools_manifest.json` —
   upstream renames tools between releases.
3. Re-run §6.2's read-only fence proof.
4. Update the `repos/reference-repos.json` pin (`reference-repos update unifi-mcp <sha>`,
   full 40-char sha) and this doc's rev line.

### 8.1 The one wheel not taken from the lock — `av` (Protect only)

`uiprotect` imports **`av`** (PyAV) for its stream layer. PyPI's `av` 17.0.1 manylinux
wheel is an **auditwheel-repaired** build: bundled ffmpeg/gnutls copies travel in a sibling
`av.libs/` directory that only the **top-level** extension modules can reach, via
`$ORIGIN/../av.libs`. The bundled libraries themselves carry **no RPATH** (verified on the
pristine wheel — this is not a nix fixup artifact), so their own transitive deps must come
from the system, and the bundle is **incomplete**: `libavformat` needs `libz.so.1`, which
auditwheel does not bundle (it is on the manylinux policy allowlist). At Protect spawn that
surfaced as `ImportError: libgnutls-…so: cannot open shared object file` — the first
unresolved dep the loader reported (2026-12-19). Network never imports `av`, so it was
unaffected.

**Fix:** drop `av` from the uv export (`--no-emit-package av`) and take it from
nixpkgs-26.05 — `python3Packages.av` is **17.0.1, the exact `uv.lock` pin**, built against
nix ffmpeg/gnutls with ordinary store RPATHs. It enters the closure through
`buildPythonApplication`'s `dependencies` → `site.addsitedir` in the wrapper. (A
`postFixup` RPATH repair on the wheelhouse copy was the alternative, but the wheel is
unusable regardless of RPATH because `libz.so.1` is absent from the bundle — the nix-native
build is strictly better and version-exact.)

When bumping upstream, check whether the new lock moves `av`: if nixpkgs carries the new
version, bump the nix input side by re-running the fakeHash flow on the protect
`wheelsHash` (the export no longer contains `av`). If nixpkgs lags, the fallback is
`wheelsHash` over an `av`-inclusive export plus a `postFixup` that restores the RPATH —
but prefer the nix-native build.

**Verified 2026-12-19:** protect launcher boots with no ImportError; `[protect-cm]
Connected to UniFi Protect` + `Global Protect connection initialized successfully` against
the live console with the provisioned read-only credentials (65 tools, lazy).

## 9. Failure modes

| Symptom                                                                        | Cause                                                                                       | Fix                                                                                            |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Launcher exits: "no UniFi network username available"                          | No sops secret, no `_FILE`, no env                                                          | Complete §4.2, or set `UNIFI_NETWORK_USERNAME(_FILE)`.                                         |
| Server starts, every call errors with a connection error                       | Console unreachable / bad DNS                                                               | Point `UNIFI_NETWORK_HOST` at the gateway address (§3).                                        |
| TLS verification error                                                         | Console certificate not trusted                                                             | Confirm the Let's Encrypt cert; only in a lab flip `UNIFI_<SERVER>_VERIFY_SSL=false`.          |
| `protect_alarm_*` returns 403                                                  | Alarm Manager v2 needs SuperAdmin                                                           | Expected — §5. Do not widen the account for the current workflow.                              |
| Tool not in the agent's list                                                   | Lazy registration                                                                           | Call `unifi_tool_index` / `protect_tool_index`, then `*_load_tools`.                           |
| A write attempt is refused with a `UNIFI_<SERVER>_READ_ONLY` message           | Layer 1 working as designed                                                                 | Nothing to fix — this is the fence.                                                            |
| Protect: `ImportError: libgnutls-…so: cannot open shared object file` at spawn | Fixed 2026-12-19 — see §8. The PyPI `av` wheel's bundled `av.libs` is incomplete under nix. | Rebuild from `fix/unifi-protect-av`; `av` now comes from nixpkgs (17.0.1, the exact lock pin). |

## 10. Rejected alternatives

- **`uvx` at runtime** — pulls unpinned latest from PyPI on every agent start (supply-chain
  surface + non-reproducible), and violates the "absolute Nix store path so PATH never
  matters" rule in `docs/mcp-servers.md` §2.
- **Docker image** — the homelab agent stack is stdio-only for local servers; a container
  adds a socket/port surface for zero benefit.
- **nixpkgs python-modules composition** — the locked closure is ahead of nixpkgs-26.05
  (mcp 2.2.0 vs 1.26.0, aiounifi 95 vs 90, uiprotect 16.16.1 vs 10.4.1); would mean
  maintaining forks. The lone exception is **`av`**, which nixpkgs happens to carry at the
  exact lock pin (17.0.1) and which is unusable from PyPI under nix — see §8.1.
- **Packaging sitemanager/access/drive/innerspace/api too** — sitemanager reaches
  `api.ui.com`; the homelab needs neither it nor the others.
- **SuperAdmin console account** — unnecessary privilege for a read-only diagnosis server.
- **Certificate pinning** — available upstream, but the console uses a public CA cert;
  verification is sufficient and survives cert renewal.
