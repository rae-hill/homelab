{
  # All secret declarations live in the modules that consume them:
  #   system-configs/nixos/secrets/smb.yaml     — host-nixos-filesystems
  #   system-configs/nixos/secrets/ssh-sk.yaml  — modules/shell/shell-ssh-sk.nix
  #     (HM user secret ssh_sk_pin → /run/user/1000/secrets/ssh_sk_pin;
  #     created at live enrollment per docs/nano-yubikey-ssh-enrollment.md)
  #   modules/identity/identity-kanidm/secrets/step-deploy-m2m.yaml —
  #     host-nixos-deploy (system-configs/nixos/deploy.nix): the Kanidm M2M
  #     client secret read ONLY by the deploy token broker
  #     (services.deploy-token-broker; docs/morph-deploy-plan.md). Shared with
  #     augustus's kanidm-deploy-client declaration. Created at live
  #     provisioning per docs/deploy-runbook.md.
  #   modules/ai/ai-opencode/secrets/nixos.yaml — opencode providers (HM)
  #   modules/homelab/homelab-ssh-cert-renewer/secrets/nixos.yaml —
  #     step_jwk_provisioner_password
  # Only the age identity stays host-local.
  sops.age.keyFile = "/home/jacob/.config/sops/age/keys.txt";
}
