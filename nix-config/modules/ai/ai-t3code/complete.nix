# t3code — feature aggregate.
#
# T3 Code agent control plane on the nixos workstation, driving opencode (the
# wrapper override in t3code-program puts the same pkgs-unstable.opencode that
# programs.opencode installs on t3's PATH).
#
# The server itself is a home-manager systemd USER service running `t3 serve`
# on LOOPBACK only (t3code-service); the network face is the Caddy mTLS vhost
# t3.plato-splunk.media (catalog entry, tailscale0-only :443) — the exact
# opencode feature idiom. The NixOS side owns the catalog entry and the managed
# policy (/etc/t3code/policy.json). Host-level Caddy settings (useInternalCA)
# and the tailscale0 :80/:443 openings are already in place on this host from
# the opencode feature — no caddy-host twin here.
#
# MCP servers: T3 gets them by INHERITANCE, not declaration. Its opencode
# driver spawns `opencode serve` with extendEnv:true and no custom environment
# (repos/t3code v0.1.8, packages/provider-opencode/src/server/OpenCodeRuntime.ts
# — `env: { OPENCODE_SERVER_PASSWORD?, OPENCODE_CONFIG_CONTENT? }, extendEnv:
# input.environment === undefined`), so the agent reads jacob's
# ~/.config/opencode/opencode.json and picks up every server declared in
# modules/ai/ai-opencode/mcp.nix (e.g. 1password). Do NOT add a T3-side MCP
# declaration; keep the T3 provider settings' custom environment / shadow home
# EMPTY or inheritance breaks. Details: docs/mcp-servers.md.
#
# See docs/t3code-nixos-plan.md.
{ inputs, ... }:
{
  flake.modules.nixos.t3code = {
    imports = with inputs.self.modules.nixos; [
      t3code-catalog
      t3code-policy
    ];
  };

  flake.modules.homeManager.t3code = {
    imports = with inputs.self.modules.homeManager; [
      t3code-program
      t3code-service
    ];
  };
}
