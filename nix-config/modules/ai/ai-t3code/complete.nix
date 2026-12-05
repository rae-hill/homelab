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
