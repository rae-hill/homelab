# grafana — declarative DASHBOARD provisioning (providers + the dashboard JSONs).
#
# WHY THIS IS A SEPARATE MODULE. service.nix owns the Grafana *runtime*
# (server settings, datasources, alerting). Dashboard provisioning is a second
# surface with its own ownership semantics, so it lives in its own file and is
# added to the `nixos.grafana` aggregate in complete.nix.
#
# HOW THE FILES REACH GRAFANA. nixpkgs'
# services.grafana.provision.dashboards.settings.providers takes
# grafanaTypes.dashboardConfig, whose required option is `options.path` — the
# path Grafana WATCHES for dashboard JSON (repos/nixpkgs-26.05/nixos/modules/
# services/monitoring/grafana.nix:190-209). mkProvisionCfg (same file, :39-52)
# passes that path through unchanged when it is set, and provisionConfDir
# (:87-121) links it into $out/dashboards as "dashboard" — or, when the value is
# a DIRECTORY, `lndir`s the directory into $out/dashboards (the `ln` helper,
# :73-86). So pointing options.path at a directory ships every .json inside it.
#
# The directory is the `dashboards/` subdirectory of this module. It holds plain
# .json files on purpose:
#   - a .json file is NOT imported by import-tree (flake.nix:60), so it needs no
#     flake-parts wrapper; a bare .nix NixOS module in nix-config/modules/ WOULD
#     be imported by import-tree and fail with "The option `environment' does
#     not exist" (the reason observability-alloy-collector.nix is one file);
#   - JSON round-trips through the Grafana UI and diffs readably, where a giant
#     Nix attrset does neither.
#
# ⚠ UID OWNERSHIP — READ BEFORE RENAMING OR REUIDING A DASHBOARD. Each JSON
# declares a fixed `uid`. Grafana treats a provisioned dashboard's uid as
# authoritative: on startup it OVERWRITES any existing dashboard with that uid,
# INCLUDING one a human hand-built in the UI. Here that is made explicit with
# allowUiUpdates = false — a save in the UI fails with HTTP 400 "Cannot save
# provisioned dashboard" (verified against grafana 13.0.13).
#   - Consequence: `homelab-deployments` is now OWNED BY THIS REPO. To change
#     that dashboard, edit dashboards/deployments.json and redeploy — a UI edit
#     is rejected, and anything saved under that uid by other means is replaced
#     on the next Grafana start.
#
# disableDeletion is FALSE on purpose: the repo is the source of truth, so
# deleting a JSON here should make the dashboard disappear on the next restart.
# Setting it true would instead strand the dashboard in Grafana as an orphan
# nobody can find in the repo. The tradeoff is that the UI can also delete a
# provisioned dashboard — harmless, because a restart restores it from the
# store.
#   - The collision that matters is a PRE-EXISTING UI dashboard already using
#     this uid. It could not be checked from outside (there is no queryable
#     Grafana here), so check it in the UI before first deploy:
#       GET /api/dashboards/uid/homelab-deployments   -> 404 means no collision
#     or Grafana → Dashboards → search "Fleet Deployments". An existing
#     dashboard of that title under a DIFFERENT uid is harmless (a duplicate
#     title, not an overwrite); only the uid collides.
#
# Every dashboard here must be valid JSON. Grafana's file provider parses only
# *.json in the watched directory (a same-content .txt is ignored — verified),
# and a malformed *.json does NOT stop Grafana: it logs
#   level=error msg="failed to load dashboard from" … error="invalid character …"
# and carries on, so the symptom is a dashboard that simply never appears.
# If a panel is missing after a deploy, grep the grafana journal for
# "failed to load dashboard from".
{ ... }:
let
  # Directory Grafana watches. lndir'd into the provisioning tree by nixpkgs, so
  # every *.json below ships without being named individually. README.md in that
  # directory is ignored by Grafana's file provider (only *.json is parsed), so
  # documentation can live next to the dashboards it describes.
  dashboardsDir = ./dashboards;
in
{
  flake.modules.nixos.grafana-dashboards =
    { ... }:
    {
      services.grafana.provision.dashboards.settings = {
        apiVersion = 1;

        providers = [
          {
            name = "homelab";
            type = "file";
            # Nix store path of the module's dashboards/ directory. Grafana reads
            # it directly (org 1 = the default org the datasources are in).
            options.path = dashboardsDir;
            orgId = 1;

            # Deliberately NOT foldered: one dashboard today does not justify a
            # folder, and an empty/unmatched folder is a provisioning failure
            # mode of its own. Add `foldersFromFilesStructure = true` (plus a
            # subdirectory per folder) when a second dashboard lands.
            disableDeletion = false;
            allowUiUpdates = false;
          }
        ];
      };
    };
}
