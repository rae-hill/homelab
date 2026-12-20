# Activation-only sudo for the CI deploy login
# (docs/agentic-cicd-plan.md §8.3 item 3).
#
# morph's remote activation is EXACTLY these two command shapes
# (DBCDK/morph v1.8.0 ssh/ssh.go SudoCmdContext → `sudo -n -p '' -k -- <cmd>`;
# nix/nix.go ActivateConfiguration):
#
#   nix-env --profile /nix/var/nix/profiles/system --set /nix/store/<drv>
#   /nix/store/<drv>/bin/switch-to-configuration <action>
#
# Everything else morph might run (secret upload helpers MakeDirs/SetOwner/
# MoveFile/…, `sudo reboot`) is deliberately NOT granted: this repo uses
# sops-nix, never morph secrets (deploy/*.nix set no deployment.secrets), and
# CI never reboots. If either ever changes, this file must grow deliberately.
#
# secure_path: NixOS' sudo is built WITHOUT --with-secure-path (verified:
# nixpkgs 26.05 pkgs/by-name/su/sudo/package.nix configureFlags), so sudo
# otherwise resolves `nix-env` through the CALLER's PATH — an env-dependent
# match that can be steered. A user-scoped `Defaults:deployer
# secure_path=/run/current-system/sw/bin` pins resolution to the system
# profile (where nix-env lives, environment.systemPackages), making the
# Cmnd_Alias *the* allowed path. Scoped to deployer, so no other user's sudo
# behavior changes.
#
# Honest scope (plan §10.3): activation of an arbitrary /nix/store path is
# root-equivalent by construction. The narrowing bounds ACCIDENTS and keeps
# unrelated privilege (reboot, secrets, user management) out of the CI
# credential — it does not survive a stolen CI credential.
{ ... }:
{
  flake.modules.nixos.deployer-sudoers =
    {
      config,
      lib,
      ...
    }:
    {
      security.sudo.extraConfig = lib.mkAfter ''
        # CI deploy login — activation only (docs/agentic-cicd-plan.md §8.3).
        Defaults:deployer secure_path = /run/current-system/sw/bin

        Cmnd_Alias DEPLOY_ACTIVATE = \
          /run/current-system/sw/bin/nix-env --profile /nix/var/nix/profiles/system --set /nix/store/*, \
          /nix/store/*/bin/switch-to-configuration switch, \
          /nix/store/*/bin/switch-to-configuration test, \
          /nix/store/*/bin/switch-to-configuration boot, \
          /nix/store/*/bin/switch-to-configuration dry-activate

        deployer ALL=(root) NOPASSWD: DEPLOY_ACTIVATE
      '';

      # Fail the build if the mapping ever drifts from the module that creates
      # the user (both are imported per host; a half-wired host would otherwise
      # deploy fine MANUALLY and fail only in CI).
      assertions = [
        {
          assertion = config.users.users ? deployer;
          message = "deployer-sudoers is imported without deployer-user (docs/agentic-cicd-plan.md §8.3)";
        }
      ];
    };
}
