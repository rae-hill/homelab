{
  # All secret declarations live in the modules that consume them:
  #   system-configs/nixos/secrets/smb.yaml     — host-nixos-filesystems
  #   system-configs/nixos/secrets/ssh-sk.yaml  — modules/shell/shell-ssh-sk.nix
  #     (HM user secret ssh_sk_pin → /run/user/1000/secrets/ssh_sk_pin;
  #     created at live enrollment per docs/nano-yubikey-ssh-enrollment.md)
  #   modules/ai/ai-opencode/secrets/nixos.yaml — opencode providers (HM)
  #   modules/homelab/homelab-ssh-cert-renewer/secrets/nixos.yaml —
  #     step_jwk_provisioner_password
  # Only the age identity stays host-local.
  sops.age.keyFile = "/home/jacob/.config/sops/age/keys.txt";
}
