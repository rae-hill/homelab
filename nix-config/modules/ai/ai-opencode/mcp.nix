# opencode — MCP servers (home-manager side).
#
# THE declaration point for MCP servers on the workstation. T3 Code needs NO
# separate declaration: its opencode driver spawns `opencode serve` with
# extendEnv:true (repos/t3code v0.1.8, packages/provider-opencode/src/server/
# OpenCodeRuntime.ts), so the agent reads this same
# ~/.config/opencode/opencode.json and inherits every server declared here
# (caveat: a T3 provider config with a custom environment/shadow home would
# break inheritance — leave those settings empty). See docs/mcp-servers.md
# for the cross-stack pattern.
#
# 1password: the OFFICIAL Environments MCP relay bundled with the 1Password
# desktop app, patchelf'd for NixOS by flake package `onepassword-mcp`
# (modules/ai/mcp-1password/package.nix). stdio transport; auth = the RUNNING
# desktop app (Settings → Developer → "Integrate with MCP clients"); the relay
# verifies its parent process binary (root-owned store paths pass). It manages
# 1Password Developer Environments (list/create/rename, append variables,
# mount local .env files) and NEVER returns secret values to the model —
# provisioning without disclosure. Config shape = opencode's native
# `mcp.servers` form, verified against vendored repos/opencode v2.1.4
# (packages/schema/src/mcp.ts LocalConfig: type/command/environment/disabled).
#
# grafana: mcp-grafana (nixpkgs-unstable) wrapped READ-ONLY by flake package
# `mcp-grafana` (modules/ai/mcp-grafana/package.nix — --disable-write +
# curated tool categories + GRAFANA_URL baked in). stdio transport; auth =
# a Grafana Viewer service-account token the wrapper resolves at exec time
# from the HM sops secret `grafana_sa_token` (never inlined here — this file
# lands in the world-readable store opencode.json). The server entry AND the
# sops declaration are gated on the encrypted file existing in the git tree
# (pattern: modules/shell/shell-ssh-sk.nix — sops-nix validates sopsFile at
# eval time, so before provisioning everything stays green and grafana is
# simply absent from opencode.json). Owner runbook: docs/grafana-mcp.md.
#
# Only import this aggregate on hosts running the 1Password desktop app
# (today: jacob@nixos). Headless hosts have no app for the relay to talk to —
# they need the SA-token server instead (see modules/ai/mcp-1password).
{ inputs, ... }:
{
  flake.modules.homeManager.opencode-mcp =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      system = pkgs.stdenv.hostPlatform.system;
      onepasswordMcp = inputs.self.packages.${system}.onepassword-mcp;
      mcpGrafana = inputs.self.packages.${system}.mcp-grafana;

      # Grafana SA token (modules/ai/mcp-grafana/secrets/nixos.yaml, key
      # `grafana_sa_token`) — created by the owner at provisioning time
      # (docs/grafana-mcp.md); until it exists in the git tree the sops
      # declaration below is inert and the grafana server entry is omitted.
      grafanaSopsFile = ../mcp-grafana/secrets/nixos.yaml;
      hasGrafanaToken = builtins.pathExists grafanaSopsFile;
    in
    {
      # Gate on the encrypted file existing: sops-nix checks sopsFile with
      # builtins.pathExists at eval time, and activation would fail trying to
      # decrypt a missing file. Defaults: ~/.config/sops-nix/secrets/grafana_sa_token,
      # mode 0400, owner jacob — readable by owner and agent shells alike.
      sops.secrets = lib.optionalAttrs hasGrafanaToken {
        grafana_sa_token = {
          sopsFile = grafanaSopsFile;
        };
      };

      programs.opencode.settings.mcp.servers = {
        "1password" = {
          type = "local";
          command = [ "${onepasswordMcp}/bin/1password-mcp" ];
        };
      }
      // lib.optionalAttrs hasGrafanaToken {
        "grafana" = {
          type = "local";
          command = [ "${mcpGrafana}/bin/mcp-grafana" ];
          # NON-secret path only: the wrapper reads the token FILE at exec
          # time and hands mcp-grafana the path (GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE),
          # so the value never enters opencode.json, the store, or the env.
          # Prefer the live sops path so drift is impossible (shell-ssh-sk pattern).
          environment.GRAFANA_TOKEN_FILE = config.sops.secrets.grafana_sa_token.path;
        };
      };
    };
}
