# grafana dashboards (declarative provisioning)

`dashboards/*.json` are Grafana dashboards, provisioned by `../dashboards.nix`
via `services.grafana.provision.dashboards.settings.providers` with
`type = "file"`. The option's `options.path` is a directory Grafana watches;
nixpkgs `lndir`s that directory into `$out/dashboards` (see `mkProvisionCfg` and
the `ln` helper in `repos/nixpkgs-26.05/nixos/modules/services/monitoring/grafana.nix`),
so every `.json` here ships without being named individually.

## Adding a dashboard

1. Drop a `.json` file here. Keep the uid stable and repo-unique, e.g.
   `"uid": "homelab-<topic>"`.
2. No Nix change is needed — the provider watches the whole directory.

Do **not** add a `.nix` file here as a bare NixOS module: `nix-config/modules/`
is imported wholesale by import-tree (`flake.nix:60`), so every `.nix` file in
that tree must be a flake-parts module, and a plain NixOS module fails with
"The option `environment' does not exist". A`.json` file is not imported and is
therefore safe. (This is why the JSONs are JSON and not a big Nix attrset: JSON
round-trips through the Grafana UI and diffs readably.)

Non-`.json` files in this directory are ignored by the provider — a same-content
`.txt` next to a broken `.json` produced no error, so `README.md` is safe here.
A malformed `.json` is _reported_ but does not stop Grafana:

```
logger=provisioning.dashboard … level=error msg="failed to load dashboard from "
  file=…/broken.json error="invalid character 't' looking for beginning of object key string"
```

It carries on, so the visible symptom is a dashboard that never appears. If one
is missing after a deploy, grep the journal for `failed to load dashboard from`.

## Ownership: provisioned dashboards are READ-ONLY in the UI

Provisioned dashboards can't be edited or saved in the UI (`allowUiUpdates` is
deliberately `false`; a save attempt fails with HTTP 400 "Cannot save
provisioned dashboard"). A fixed `uid` in the file also means: **on startup,
Grafana overwrites any existing dashboard with the same uid, including one
hand-built in the UI.**

Consequence: edit the JSON here and redeploy — a UI edit will be lost. If you
want to prototype in the UI, use a _different_ uid, then export the JSON back
here.

`disableDeletion` is deliberately **false**: the repo is the source of truth, so
removing a JSON should remove the dashboard on the next restart. Setting it true
would instead strand the dashboard in Grafana as an orphan with no source in the
repo. The tradeoff — the UI can also delete a provisioned dashboard — is
harmless, because a restart restores it from the store.

Check for a uid collision before deploying a new dashboard (a dashboard with the
same _title_ but a different uid is harmless — a duplicate, not an overwrite):

```sh
curl -s -u "$USER:$PASS" 'https://grafana.<domain>/api/dashboards/uid/homelab-deployments'
# 404 => no collision
```

Or in the UI: Dashboards → search the title. `allowUiUpdates` is a deliberate
choice, not an oversight: the repo is the source of truth, and a dashboard that
silently diverges between the store and the running Grafana is harder to reason
about than one that is simply read-only.

## Current dashboards

| File               | uid                   | Title             |
| ------------------ | --------------------- | ----------------- |
| `deployments.json` | `homelab-deployments` | Fleet Deployments |

### Fleet Deployments

Panels read from the shared journal pipeline (`unit`, `hostname`, `syslevel`,
`container`, `transport` labels — see
`../../observability-alloy-collector.nix`; note there is NO `service_name`
label) and from Prometheus.

Three things about the data shape matter, and all three are load-bearing:

1. **Each activation logs the start phrase inside BOTH lines.** The start line is
   `switching to system configuration <toplevel>`; the success line is
   `finished switching to system configuration <toplevel>`, which **contains**
   the start phrase as a substring. A naive `|= "switching to system
   configuration"` therefore counts every successful activation **twice**
   (verified against a local Loki: 2 activations counted as 4). All counting
   panels anchor the regex at `^` and match the start line only. The invariant
   to check after any edit: `starts == finished + failed` per host.
2. **A failed activation has a third shape:** `switching to system configuration
   <toplevel> failed (status N)`. It starts like a start line, so the anchor
   must also require the toplevel to be the end of the line.
3. **Toplevel store paths are opaque identifiers, not revisions.** The fleet's
   toplevels are named `26.05pre-git`, while a local eval of the SAME commit
   yields `26.05.20261204.64ac961`, because nixpkgs' `versionSuffix` reads a
   `.version-suffix` file (`repos/nixpkgs-26.05/lib/trivial.nix:512-516`) that
   GitHub tarballs lack. So a toplevel path can answer "did this host change",
   never "which revision is this". Do not present one as a version.

Activation **duration** comes from systemd's own accounting line
(`nixos-rebuild-switch-to-configuration.service: Consumed … over 14.298s wall
clock time`), not from subtracting two log timestamps: LogQL has no pairwise
join, so a start→finish delta would have to assume the lines pair up in order,
which a failed or overlapping activation breaks. The `regexp`/`label_format`
pipeline handles both `14.298s` and `1min 20.988s`; a naive `([0-9.]+)s` pattern
silently reports `20.988` for a `1min 20.988s` activation. systemd only emits
this line for some activations (19 of 30 on the workstation journal), so a
missing value means "not recorded", not zero.

Host coverage is uneven and the panels say so rather than looking broken:

- Journals reach Loki from **augustus, cicero, aedilis, nixos**.
  **praeconinus ships nothing** (no collector; deferred), so it never appears in
  a log panel. The "Hosts reporting" stat makes that explicit.
- A scraped **node_exporter** exists only on **augustus, cicero, aedilis**. The
  `node_*` panels therefore cover those three; `nixos` and `praeconinus` have no
  filesystem/load metrics in Prometheus at all. `up{job="tailscale"}` is the only
  per-host liveness series covering all six.

Old 04:00 activations on the workstation were `system.autoUpgrade` runs, not
deploys. That job was removed on 2026-12-23, so new noise stops, but historical
data still contains it. The dashboard does not filter them out — any filter wide
enough to hide them would also hide real deploys.
