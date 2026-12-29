# Grafana MCP server — read-only diagnosis wrapper (flake package `mcp-grafana`).
#
# Wraps nixpkgs-unstable's mcp-grafana (v2.3.0 today; nixpkgs 26.05/26.11 carry a
# stale 0.14.0) into a stdio MCP server usable by BOTH agent stacks with one
# identical tool surface:
#
#   * opencode/t3code on the workstation (modules/ai/ai-opencode/mcp.nix —
#     gated on the HM sops secret existing; docs/grafana-mcp.md), and
#   * openclaw on mini (modules/ai/ai-openclaw/service.nix — gated by
#     grafanaMcpEnabled until the sops key is provisioned).
#
# The wrapper bakes in three things and resolves the auth token at exec time:
#
# 1. GRAFANA_URL — the augustus Grafana public URL from the service registry
#    (constants.services.grafana.url), overridable via env.
# 2. READ-ONLY SCOPING — `--disable-write` (mcp-grafana's read-only mode: no
#    create/update of dashboards, incidents, alert rules, annotations,
#    snapshots; verified against v2.3.0 `--help`) plus a curated
#    `--enabled-tools` category list covering the homelab stack (Prometheus,
#    Loki, Tempo, alerting, dashboards) and dropping Grafana-Cloud-only and
#    raw-API categories (incident, oncall, asserts, pyroscope, rendering,
#    snapshot, plugin, api, config, provisioning). Under these flags v2.3.0
#    registers exactly the 38 read/diagnosis tools enumerated in the openclaw
#    toolFilter (tools/list verified 2026-12-06). Query execution is KEPT
#    (--disable-query NOT set): running PromQL/LogQL/TraceQL queries is the
#    whole point of production diagnosis; the Grafana service account's
#    Viewer role is the server-side fence.
# 3. TELEMETRY OFF — `--usage-stats disabled` (house style: no anonymous
#    reporting; matches Grafana's own analytics.reporting_enabled=false).
#
# Auth = a Grafana SERVICE ACCOUNT token (SA `agents-mcp`, Viewer role —
# owner-provisioned in the Grafana UI; runbook: docs/grafana-mcp.md). The
# token value never enters the Nix store, any rendered config, or (on the
# file path) the process environment: the wrapper resolves, in order,
#
#   a. GRAFANA_SERVICE_ACCOUNT_TOKEN / GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE
#      already in env — mini's path: the openclaw gateway wrapper exports the
#      token from its sops secret (same pattern as OP_SERVICE_ACCOUNT_TOKEN);
#   b. GRAFANA_TOKEN_FILE — the workstation path: opencode's MCP `environment`
#      points it at the HM sops secret's live path;
#   c. the HM sops-nix default path (~/.config/sops-nix/secrets/grafana_sa_token,
#      repos/sops-nix modules/home-manager/sops.nix `defaultSecretsDir`) as a
#      fallback for manual runs.
#
# In cases (b)/(c) the wrapper exports GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE (NOT
# the value): mcp-grafana ≥2.x reads the file fresh on every request, so token
# rotation needs no restart and the secret never appears in the process env.
# GRAFANA_API_KEY is deliberately unused — deprecated upstream in favor of
# GRAFANA_SERVICE_ACCOUNT_TOKEN (verified in v2.3.0 strings + Grafana docs).
#
# The wrapper script is ShellCheck-gated via constants.shell.mkScript +
# flake.lintedShellScripts (nix-config/lib/shell.nix).
#
# Bumping: track pkgs-unstable.mcp-grafana; after a version bump re-verify the
# flags (`--help`) and re-enumerate tools/list to refresh the openclaw
# toolFilter allowlist (docs/grafana-mcp.md §Caveats).
{
  inputs,
  lib,
  config,
  ...
}:
let
  pkgsFor = system: import inputs.nixpkgs-unstable { inherit system; };

  grafanaUrl = config.constants.services.grafana.url;

  # Curated read/diagnosis categories (verified against v2.3.0 --help defaults;
  # see the header comment for what is excluded and why).
  enabledTools = "search,datasource,prometheus,loki,alerting,dashboard,folder,tempo,annotations,navigation,docs,user";

  mcpGrafanaFlags = [
    "--disable-write"
    "--enabled-tools"
    enabledTools
    "--usage-stats"
    "disabled"
  ];

  # pkgs -> derivation, so the same spec serves the flake packages below and
  # the repo-wide ShellCheck gate registry (nix-config/lib/shell.nix).
  mkMcpGrafana =
    { pkgs }:
    let
      mcpGrafana = pkgs.mcp-grafana; # nixpkgs-unstable (2.3.0)
    in
    config.constants.shell.mkScript pkgs {
      name = "mcp-grafana";
      text = ''
        # Token resolution: env passthrough (mini: openclaw gateway wrapper
        # exports from sops) -> GRAFANA_TOKEN_FILE (workstation: opencode MCP
        # environment = the HM sops secret path) -> HM sops-nix default path.
        # The file path (never the value) is handed to mcp-grafana, which
        # re-reads it on every request. Runbook: docs/grafana-mcp.md.
        if [[ -z "''${GRAFANA_SERVICE_ACCOUNT_TOKEN:-}" && -z "''${GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE:-}" ]]; then
          token_file="''${GRAFANA_TOKEN_FILE:-$HOME/.config/sops-nix/secrets/grafana_sa_token}"
          if [[ ! -r "$token_file" ]]; then
            echo "mcp-grafana: no Grafana service-account token available." >&2
            echo "mcp-grafana: set GRAFANA_SERVICE_ACCOUNT_TOKEN(_FILE) or GRAFANA_TOKEN_FILE, or" >&2
            echo "mcp-grafana: provision the sops secret first (runbook: docs/grafana-mcp.md)." >&2
            exit 1
          fi
          export GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE="$token_file"
        fi
        export GRAFANA_URL="''${GRAFANA_URL:-${grafanaUrl}}"
        exec "${lib.getExe mcpGrafana}" ${lib.escapeShellArgs mcpGrafanaFlags} "$@"
      '';
      meta = {
        description = "Read-only Grafana MCP server (mcp-grafana wrapper: service-account token from env/file, --disable-write)";
        homepage = "https://github.com/grafana/mcp-grafana";
        license = lib.licenses.asl20;
        mainProgram = "mcp-grafana";
        platforms = [
          "x86_64-linux"
          "aarch64-darwin"
        ];
      };
    };
in
{
  # Workstation (opencode + t3code inheritance).
  flake.packages.x86_64-linux.mcp-grafana = mkMcpGrafana {
    pkgs = pkgsFor "x86_64-linux";
  };

  # mini (openclaw). Built ON mini (darwin); eval-only from the workstation.
  flake.packages.aarch64-darwin.mcp-grafana = mkMcpGrafana {
    pkgs = pkgsFor "aarch64-darwin";
  };

  # ShellCheck gate coverage (checks/shellcheck.nix builds every entry).
  flake.lintedShellScripts = [
    (pkgs: mkMcpGrafana { pkgs = pkgsFor pkgs.stdenv.hostPlatform.system; })
  ];
}
