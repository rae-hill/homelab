# t3code — server user service (home-manager side).
#
# `t3 serve` on LOOPBACK only; the Caddy mTLS vhost (t3code-catalog) is the
# only network face. Deliberately NOT `t3 service install`: that writes its own
# unit + self-updating launcher outside the Nix store — here systemd owns the
# lifecycle and nixpkgs owns updates (the managed policy additionally turns
# off t3's own update checks). T3CODE_HOME unset → default ~/.t3 (restic-backed
# home); runtime state lives in ~/.t3/userdata.
#
# Linger for jacob is already enabled on this host
# (system-configs/nixos/system.nix), so the unit survives reboots without a
# graphical login; sd-switch applies it.
#
# See docs/t3code-nixos-plan.md.
{
  config,
  inputs,
  ...
}:
let
  # Port/URL facts from the flake-parts level (service-registry.nix), same
  # capture pattern as ai-opencode/web.nix — `constants` is not part of the
  # home-manager module system.
  svc = config.constants.services.t3code; # subdomain "t3", port 3773
in
{
  flake.modules.homeManager.t3code-service =
    { pkgs-unstable, ... }:
    let
      t3code = pkgs-unstable.t3code.override {
        enableOpencode = true; # identical derivation to t3code-program
        enableCodex = false;
      };
    in
    {
      systemd.user.services.t3code = {
        Unit.Description = "T3 Code agent control-plane server";
        Service = {
          ExecStart = "${t3code}/bin/t3 serve --no-browser --host 127.0.0.1 --port ${toString svc.port}";
          Restart = "always";
          RestartSec = 5;
        };
        Install.WantedBy = [ "default.target" ];
      };
    };
}
