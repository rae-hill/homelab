---
name: nix-services
description: NixOS systemd service patterns in nix-config: failure-notifs Pushover notifications, attachServices placement rules, message priority, and podman container-to-service naming. Use when creating or modifying systemd services, OCI containers, or failure notifications in nix-config.
---

# Nix Services & Systemd Patterns

## Failure Notifications

Systemd service failures on the always-on NixOS servers (**augustus, cicero, praeconinus, aedilis**) are reported **directly to Pushover**. The `nixos` workstation and darwin `mini` are deliberately excluded: a desktop that sleeps/reboots would page noisily on transient churn (and `identity-yubikey-client-cert` already documents nixos as having no failure-notifs stack), and mini is out of scope (darwin).

### How It Works

1. The `failure-notifs` module (`nix-config/modules/homelab/homelab-failure-notifs/`) defines a oneshot **TEMPLATE** systemd service `failure-notifs@.service`.
2. Each monitored service attaches `OnFailure=failure-notifs@%N.service`, so a failing `foo.service` starts its OWN instance `failure-notifs@foo.service` (`%N` = the failing unit's name minus its type suffix — systemd.unit(5) Example 3). `attachServices` accepts only `.service` units (asserted at eval); a non-service unit would query the wrong unit because `%N` strips the suffix. systemd then passes `MONITOR_UNIT`, `MONITOR_SERVICE_RESULT`, `MONITOR_EXIT_CODE`, `MONITOR_EXIT_STATUS`, `MONITOR_INVOCATION_ID` to that instance's ExecStart (also passed through to the notifier as `$1` = `%i`, the escaped instance name — a fallback identity; `%I` would unescape dashes into slashes).
   - **CRITICAL:** those `MONITOR_*` vars are passed ONLY when a SINGLE unit triggers the handler. A shared static `failure-notifs.service` (the OLD design, attached to 20+ units) makes systemd drop them entirely — which is why every alert used to render the reason as `unknown` (systemd.exec(5): "when multiple services specify the same unit as their OnFailure= ... handler, those variables will not be passed"). The per-unit template instance is exactly what guarantees the metadata. Do NOT revert to a single static handler.
3. The service `POST`s directly to the Pushover Messages API (`https://api.pushover.net/1/messages.json`) with `token` + `user` + `message` (mirroring how Grafana talks to Pushover). There is no intermediary — the former Apprise container was removed because it was unreliable.
4. **Restart classification (added 2026-12-29).** Deploy restarts (`nixos-rebuild` stop→start) make units exit non-zero (143 SIGTERM / 137 SIGKILL / 130 SIGINT), so systemd records `result=exit-code` and fires `OnFailure` even though the unit is restarted seconds later. The handler waits `services.failure-notifs.restartGraceSeconds` (default `20`s, 0 disables), then checks the unit's live state with `systemctl show -p ActiveState/SubState/LoadState`: `active`/`activating`/`reloading` (excluding `activating/auto-restart`, which is a FAILED unit awaiting an automatic `Restart=` retry), or a **queued start/restart job** in `systemctl list-jobs` (handles a slow start wave/ordering deps), counts as restarting — `deactivating`/stopping does NOT, so a unit stuck stopping still pages; a unit that is not `LoadState=loaded` pages. It also requires `NRestarts = 0`: the counter resets on any manual start/restart (deploy stop→start) and only increments on automatic `Restart=` crash-retries, so a non-zero value keeps the failure alert. Every `systemctl` call is bounded by `timeout 10`. A restart gets a **restarting** notification instead of a failure alert — restart icon `services.failure-notifs.restartEmoji` (default `🔄`), title prefix `services.failure-notifs.restartTitlePrefix` (default `systemd restarting`), message `Status: RESTARTING (not failed) — state <Active>/<Sub> after the grace window`. A unit still `failed`/`inactive` with no queued start/restart job, or one with `NRestarts > 0`, sends the normal 🚨 failure alert (`Status: FAILED`, or `Status: FAILED (state check disabled)` when `restartGraceSeconds = 0`). Free-form title/emoji options are shell-escaped at build time.

The Pushover user key + app token are ACCOUNT-WIDE (the same two values on every host; the app token is also shared with Grafana alerting), and every host's sops yaml carries the SAME age recipients — so the fleet shares ONE encrypted file, `nix-config/system-configs/augustus/secrets/failure-notifs.yaml`. DELIVERY is SecretSpec (the Phase 3b pilot of `docs/secretspec-migration-plan.md`): the unit's ExecStart is an exec wrapper (`constants.secretspec.mkWrapper` from `nix-config/lib/secretspec.nix`) running `secretspec run --profile <host> --scope failure-notifs-<host>`; both secrets are declared `as_path = true`, so the wrapper's glue exports `PUSHOVER_USER_KEY_FILE`/`PUSHOVER_TOKEN_FILE` pointing at 0400 temp files that die with the process. There are no `sops.secrets.pushover_*` declarations and no `/run/secrets` files for this service. augustus declares its profile/scope in `system-configs/augustus/secretspec.toml`; the other servers declare theirs in the module-level `modules/homelab/homelab-failure-notifs/secretspec.toml` (per-host `[profiles.<host>]` + `[scopes.failure-notifs-<host>]`, all reading that one shared file via the `sops_failure_notifs` provider). Enabling the module on a new server therefore needs NO new sops file — just a profile+scope stanza reusing the shared credential.

### Attaching Services to Failure Notifications

To monitor a new systemd service for failures, add this to the relevant Nix module:

```nix
services.failure-notifs.attachServices = [
  "my-service-name"
];
```

NixOS merges list options by concatenation, so multiple modules can each contribute to `attachServices` independently.

### Where to Place `attachServices`

- **Host-exclusive service modules** — imported by exactly one host that enables failure-notifs (augustus: kanidm, postgres, habitsync, planka, home-assistant, minecraft, openwebui, radius, it-tools; cicero: step-ca in `identity-step-ca.nix`): Place directly in the service module file.
- **Shared modules** — imported by more than one host (caddy, homelab-api, homelab-secret-provisioner, technitium) — or host-level services (tailscaled), or a service whose module is shared but only one host runs it (aedilis's `technitium-dns-server`: `networking-technitium` is also imported by augustus's technitium-kanidm): Place in the host's system config (`nix-config/system-configs/<host>/system.nix`). Two reasons: a host importing the shared module WITHOUT failure-notifs would fail to eval (`services.failure-notifs` option absent), and attaching in the shared module could create an empty/broken unit on a host that imports the module but doesn't run that service.

### Current Attached Services

Augustus-only modules contribute:

- `kanidm`, `restic-backups-kanidm`, `kanidm-posix-provision`
- `postgresql`, `postgresql-provision-passwords`, `postgresql-update-certs`, `restic-backups-postgres`
- `podman-habitsync`, `restic-backups-habitsync`
- `podman-planka`, `restic-backups-planka`
- `home-assistant`
- `minecraft-server-vanilla`, `restic-backups-minecraft`
- `open-webui`, `restic-backups-openwebui`
- `podman-radiusd`
- `podman-it-tools`

Private augustus config (`augustus/system.nix`) contributes:

- `caddy`
- `homelab-api`
- `homelab-secret-provisioner`
- `tailscaled`

Cicero: `step-ca` (identity-step-ca.nix), `alloy` (cicero/observability/alloy.nix), `caddy` + `tailscaled` (cicero/system.nix).

Praeconinus (praeconinus/system.nix): `caddy`, `homelab-api`, `homelab-secret-provisioner`, `tailscaled`.

Aedilis (aedilis/system.nix): `technitium-dns-server`, `caddy`, `tailscaled`.

### Message Priority

`services.failure-notifs.priority` sets the Pushover priority (-2..2; default `1` = high, bypasses quiet hours). Use `2` for emergency (requires acknowledgement). `titlePrefix` and `emoji` customise the notification title. There is no longer a tag/group indirection layer — severity is a direct Pushover priority.

> Future need: a general-purpose way for _applications_ (not just systemd units) to submit notifications. Apprise previously filled this role but was unreliable and has been removed; a replacement is TBD.

NixOS `virtualisation.oci-containers.containers.<name>` creates a systemd service named `podman-<name>.service`. Use this name when referencing containers in `attachServices` or systemd dependency declarations.

| Container definition   | Systemd service name |
| ---------------------- | -------------------- |
| `containers.planka`    | `podman-planka`      |
| `containers.habitsync` | `podman-habitsync`   |
| `containers.it-tools`  | `podman-it-tools`    |
| `containers.radiusd`   | `podman-radiusd`     |
