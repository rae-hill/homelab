{ config, lib, ... }:
{
  # Register the deploy scripts (token broker + cert helper) into the repo-wide
  # ShellCheck gate. Both are built inside the `nixos` workstation evaluation
  # (they interpolate host option values), stashed in the internal
  # `services.deploy-token-broker._lintScripts` /
  # `services.deploy-ssh-cert._lintScript` options, and harvested here — the
  # exact pattern of provisioners-technitium/shellcheck.nix. Building
  # checks.shellcheck then runs each script's writeShellApplication checkPhase
  # under `nix flake check` without building the workstation host.
  #
  # Packages are x86_64-linux (the workstation), matching the Linux-only scope
  # of checks.shellcheck, so the spec ignores the per-system pkgs.
  flake.lintedShellScripts =
    let
      nixos = config.flake.nixosConfigurations.nixos or null;
      brokerScripts =
        if nixos == null then [ ] else nixos.config.services.deploy-token-broker._lintScripts;
      certScript = if nixos == null then null else nixos.config.services.deploy-ssh-cert._lintScript;
      scripts = brokerScripts ++ (if certScript == null then [ ] else [ certScript ]);
    in
    map (pkg: (_pkgs: pkg)) scripts;
}
