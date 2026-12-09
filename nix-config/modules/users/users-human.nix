# Human users. `users-human` is the aggregate every NixOS host imports; the
# per-user modules exist for selective use. SSH authorized keys are the UNION
# of the fleet's keys (yk3 + the FIPS break-glass key + ecdsa) — remote access
# is additionally gated by services.openssh.settings.AllowUsers (defaults to
# [ "jacob" ] via the shell-ssh openssh module; aedilis overrides to admin).
#
# Certificate principals (sshd AuthorizedPrincipalsFile) are PER USER:
#   - rae@plato-splunk.media — interactive kanidm-OIDC browser-flow certs
#     (the legacy `step ssh proxycommand` login; still works for bootstrap).
#   - jacob / admin — browserless deploy certs from the step-ca
#     `kanidm-deploy` provisioner (docs/morph-deploy-plan.md), scoped so the
#     public-facing `admin` account never accepts the `jacob` principal and
#     vice versa. When AuthorizedPrincipalsFile is set, sshd accepts ONLY
#     listed principals for cert auth (the username is NOT an implicit
#     principal) — hence the explicit entries.
{ inputs, ... }:
let
  certPrincipalsBase = [ "rae@plato-splunk.media" ];
  authorizedKeys = [
    "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIKpkbeZ6o6dX4eTh/Ak1i9rnb41XohfQdUISJ9QQepnkAAAABHNzaDo= yk3-ssh-ed25519"
    # OWNER BREAK-GLASS: YubiKey 5C NFC FIPS (serial 27193970) — raw-key auth
    # for when step-ca/kanidm are down and cert auth is impossible. The blob
    # is the workstation's ~/.ssh/yk_ssh_keys/id_ed25519_sk.pub; the legacy
    # "yk5" comment mislabeled it (verified identical 2026-12-08). Kept
    # deliberately per owner decision — do NOT remove during yk1 retirement.
    "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIApcg0ug0kJ6QAsv/hDOyva7qk7efKQhBzI1Ty4J7nISAAAABHNzaDo= yk5-ssh-ed25519"
    "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBD6gE/UA8NCZkxImg073c02kzh3P6ohV8DLzTXQeoJanwCDJgWYMsQI55XoYqanK8n/xooiKEkt3MCIAmG9EtTs="
  ];
in
{
  flake.modules.nixos.users-jacob =
    { pkgs, ... }:
    {
      users.users.jacob = {
        isNormalUser = true;
        description = "Jacob Alford";
        extraGroups = [
          "networkmanager"
          "wheel"
        ];
        openssh.authorizedPrincipals = certPrincipalsBase ++ [ "jacob" ];
        openssh.authorizedKeys.keys = authorizedKeys;
        shell = pkgs.zsh;
      };
    };

  flake.modules.nixos.users-rae =
    { pkgs, ... }:
    {
      users.users.rae = {
        isNormalUser = true;
        description = "Rae Hill";
        extraGroups = [
          "networkmanager"
          "wheel"
        ];
        openssh.authorizedPrincipals = certPrincipalsBase;
        openssh.authorizedKeys.keys = authorizedKeys;
        shell = pkgs.zsh;
      };
    };

  flake.modules.nixos.users-admin =
    { pkgs, ... }:
    {
      users.users.admin = {
        isNormalUser = true;
        description = "Aedilis Administrator";
        extraGroups = [
          "networkmanager"
          "wheel"
        ];
        openssh.authorizedPrincipals = certPrincipalsBase ++ [ "admin" ];
        openssh.authorizedKeys.keys = authorizedKeys;
        shell = pkgs.zsh;
      };
    };

  # Aggregate: all human users, imported by every NixOS host.
  flake.modules.nixos.users-human = {
    imports = with inputs.self.modules.nixos; [
      users-jacob
      users-rae
      users-admin
    ];
  };
}
