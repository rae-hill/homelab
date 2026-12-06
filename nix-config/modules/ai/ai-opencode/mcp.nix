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
# Only import this aggregate on hosts running the 1Password desktop app
# (today: jacob@nixos). Headless hosts have no app for the relay to talk to —
# they need the SA-token server instead (see modules/ai/mcp-1password).
{ inputs, ... }:
{
  flake.modules.homeManager.opencode-mcp =
    { pkgs, ... }:
    let
      onepasswordMcp = inputs.self.packages.${pkgs.stdenv.hostPlatform.system}.onepassword-mcp;
    in
    {
      programs.opencode.settings.mcp.servers = {
        "1password" = {
          type = "local";
          command = [ "${onepasswordMcp}/bin/1password-mcp" ];
        };
      };
    };
}
