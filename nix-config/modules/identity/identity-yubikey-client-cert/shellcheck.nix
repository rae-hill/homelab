# Register the yubikey-client-cert wrapper scripts into the ShellCheck gate.
#
# The scripts are built inside the `nixos` workstation evaluation (they
# interpolate host option values: serial, pinFile, certPath, …) and stashed in
# the internal `services.yubikey-client-cert._lintScripts` list whenever a
# serial is configured — even while the service is still disabled pre-
# enrollment. We harvest that list here (technitium shellcheck.nix pattern) so
# `nix build .#checks.x86_64-linux.shellcheck` lints them without building the
# host. The packages are x86_64-linux, matching the Linux-only scope of the
# gate; the darwin wrappers share the identical script text.
{ config, ... }:
{
  flake.lintedShellScripts =
    let
      workstation = config.flake.nixosConfigurations.nixos or null;
      scripts =
        if workstation == null then [ ] else workstation.config.services.yubikey-client-cert._lintScripts;
    in
    map (pkg: (_pkgs: pkg)) scripts;
}
