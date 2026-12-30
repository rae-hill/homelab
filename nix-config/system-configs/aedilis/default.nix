{ inputs, config, ... }:
let
  nixos = inputs.self.modules.nixos;
in
{
  # Host-local flake-parts modules (system-configs isn't import-tree'd): the
  # aedilis Technitium layer and the bespoke host files register
  # flake.modules.nixos.{technitium-aedilis*,host-aedilis-*} via these imports.
  imports = [
    ./catalog.nix
    ./technitium.nix
    ./hardware.nix
    ./security.nix
    ./system.nix
    ./programs.nix
  ];

  flake.nixosConfigurations.aedilis = inputs.nixpkgs.lib.nixosSystem {
    system = "x86_64-linux";
    specialArgs = {
      inherit inputs;
      pkgs-unstable = import inputs.nixpkgs-unstable {
        system = "x86_64-linux";
        config.allowUnfree = true;
      };
    };
    modules = [
      inputs.home-manager.nixosModules.home-manager
      inputs.nixvim.nixosModules.nixvim
      inputs.sops-nix.nixosModules.sops

      nixos.system-base
      nixos.system-revision
      # Publishes system.configurationRevision as the homelab_configuration_revision_info
      # gauge (node_exporter textfile collector), so the drift dashboard can see which
      # commit this host runs. Enabled where the host configures its node_exporter.
      nixos.configuration-revision-metric
      nixos.system-nix-base
      nixos.system-locale
      nixos.system-boot-base
      nixos.system-boot-grub
      nixos.system-networking-dns-host
      nixos.system-security-base
      nixos.users-human
      # CI deploy login + activation sudo + tailnet SSH
      # (docs/agentic-cicd-plan.md §8.3).
      nixos.deployer-target
      nixos.homelab-service-dns-host
      nixos.technitium-aedilis
      nixos.failure-notifs

      nixos.host-aedilis-hardware
      nixos.host-aedilis-security
      nixos.host-aedilis-system
      nixos.host-aedilis-programs
      ./sops.nix

      { networking.hostName = "aedilis"; }
    ];
  };
}
