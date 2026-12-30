{ inputs, config, ... }:
let
  nixos = inputs.self.modules.nixos;
in
{
  # Host-local flake-parts modules (system-configs isn't import-tree'd, so the
  # bespoke host files register flake.modules.nixos.host-nixos-* via these
  # imports and are referenced below like any shared module).
  imports = [
    ./catalog.nix
    ./hardware.nix
    ./filesystems.nix
    ./security.nix
    ./system.nix
    ./programs.nix
    ./deploy.nix
    ./observability.nix
  ];

  flake.nixosConfigurations.nixos = inputs.nixpkgs.lib.nixosSystem {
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
      inputs.catppuccin.nixosModules.catppuccin
      inputs.nixvim.nixosModules.nixvim
      inputs.sops-nix.nixosModules.sops
      inputs.quadlet-nix.nixosModules.quadlet

      nixos.system-base
      nixos.system-revision
      # Publishes system.configurationRevision as the homelab_configuration_revision_info
      # gauge (node_exporter textfile collector), so the drift dashboard can see which
      # commit this host runs. Enabled where the host configures its node_exporter.
      nixos.configuration-revision-metric
      nixos.system-boot-systemd
      nixos.system-networking
      nixos.system-security-base
      nixos.system-security-smartcard
      nixos.shell-ssh-server
      nixos.shell-ssh-client
      nixos.users-human
      nixos.desktop-complete
      nixos.desktop-1password-gui
      nixos.desktop-firefox
      nixos.desktop-uxplay-gnome
      nixos.desktop-via
      nixos.desktop-nvidia
      nixos.desktop-virtualization
      nixos.desktop-restic
      nixos.identity-kanidm-client
      nixos.yubikey-client-cert
      nixos.games-steam
      nixos.system-cifs
      nixos.homelab-service-apphost
      nixos.opencode
      nixos.t3code
      nixos.deploy-token-broker
      nixos.deploy-ssh-cert
      # Self-hosted GitHub Actions runner for the merge-triggered deploy
      # workflow (docs/agentic-cicd-plan.md §9 option (d), owner decision
      # 2026-12-19). Label `homelab`; runs as `ghrunner`.
      nixos.github-runner

      nixos.host-nixos-hardware
      nixos.host-nixos-filesystems
      nixos.host-nixos-security
      nixos.host-nixos-system
      nixos.host-nixos-programs
      nixos.host-nixos-deploy
      # Journald → augustus' loki-push over mTLS: catalog entry for the Alloy
      # client cert (clientCertOnly, ACME http-01 via the Caddy already on this
      # host), the cert's group, the host-level security.acme defaults, and the
      # shared alloy-collector wiring.
      nixos.host-nixos-observability
      ./sops.nix

      { networking.hostName = "nixos"; }
    ];
  };
}
