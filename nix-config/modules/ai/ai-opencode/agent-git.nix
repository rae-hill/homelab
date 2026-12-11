# agent-git 1Password SSH lane — home-manager side (docs/agent-git-1password.md).
#
# Declare the sops secret `op_agent_sa_token` consumed by
# scripts/agent-git.sh: the 1Password SERVICE ACCOUNT token (SA
# `homelab-agent-bot-sa`, read-only on the `homelab-agents` vault) that lets
# AGENTS fetch the GitHub bot's SSH keypair
# at every invocation — the headless commit/push lane for when the owner is
# not home to touch her YubiKey nano. The bot's PRIVATE KEY itself is NEVER
# stored in sops; 1Password is the key's source of truth (owner decision
# 2026-12-11). The owner's nano lane (modules/shell/shell-ssh-sk.nix + the
# github.com ssh block in home-configs/jacob-nixos.nix) is untouched — this
# is an additive second lane.
#
# Secret-file lifecycle follows the ssh_sk_pin precedent exactly
# (modules/shell/shell-ssh-sk.nix): the encrypted yaml secrets/agent-git.yaml
# is created by the OWNER at provisioning time (sops is denied to agents;
# runbook §3). Until it exists in the git tree the declaration below is inert
# — sops-nix validates sopsFile at eval time — so everything stays green and
# agent-git.sh fails cleanly with a readable "token file not readable" error.
#
# WHY A DEDICATED secrets/agent-git.yaml instead of a new key in this
# module's existing secrets/nixos.yaml: that file already exists (provider
# API keys), and builtins.pathExists cannot gate on the presence of a KEY
# inside an encrypted file — declaring op_agent_sa_token there would break HM
# activation until the owner's sops edit lands. A dedicated file keeps the
# gate working: merging this wiring is safe on its own, and the secret
# activates the moment the owner commits the encrypted yaml.
{ lib, ... }:
let
  sopsFile = ./secrets/agent-git.yaml;
  hasTokenFile = builtins.pathExists sopsFile;
in
{
  flake.modules.homeManager.opencode-agent-git =
    { config, ... }:
    {
      sops.secrets = lib.optionalAttrs hasTokenFile {
        op_agent_sa_token = {
          inherit sopsFile;
          # Defaults: ~/.config/sops-nix/secrets/op_agent_sa_token (sops-nix HM
          # defaultSecretsDir), mode 0400, owner = the HM user (jacob) —
          # readable by agent shells (agents run AS jacob), same landing spot
          # as ssh_sk_pin.
        };
      };

      home.sessionVariables = {
        # scripts/agent-git.sh reads the token file from here. Prefer the live
        # sops path so drift is impossible (shell-ssh-sk pattern); the literal
        # is sops-nix's deterministic HM default for the pre-provisioning
        # state.
        OP_AGENT_SA_TOKEN_FILE =
          if hasTokenFile then
            config.sops.secrets.op_agent_sa_token.path
          else
            "/home/jacob/.config/sops-nix/secrets/op_agent_sa_token";
      };
    };
}
