# agent-git 1Password lanes — home-manager side (docs/agent-git-1password.md).
#
# Declares the TWO sops secrets consumed by scripts/agent-git.sh — one per
# lane of the two-bot separation-of-duties design (owner amendments
# 2026-12-11):
#
#   * op_agent_sa_token    — WRITE lane: 1Password service-account token
#     (`homelab-agent-bot-sa`, read-only on vault `homelab-agents`); the
#     agent fetches the GitHub bot's (rae-hill-bot) SSH keypair with it at
#     every invocation — the headless commit/push lane for when the owner is
#     not home to touch her YubiKey nano.
#   * op_reviewer_sa_token — REVIEW lane: token of a SECOND service account
#     (`homelab-agent-reviewer-sa`, read-only ONLY on the separate vault
#     `homelab-agent-reviewers`); the agent fetches the approval-only
#     CLASSIC PAT (public_repo scope only — fine-grained PATs cannot target
#     collaborator repos on another user's repo; runbook §3.4b) of the
#     reviewer bot (rae-hill-bot-reviewer) with it.
#     Two vaults / two SAs are a DELIBERATE REQUIREMENT: one SA reaching
#     both credentials would collapse the author/approver separation
#     (runbook §1).
#
# The bot PRIVATE KEY and the reviewer PAT themselves are NEVER stored in
# sops; 1Password is their source of truth (owner decision 2026-12-11). The
# owner's nano lane (modules/shell/shell-ssh-sk.nix + the github.com ssh
# block in home-configs/jacob-nixos.nix) is untouched — these are additive
# lanes.
#
# SECRET FILE (owner direction, supersedes the earlier dedicated-file plan):
# both tokens live as two KEYS in this module's EXISTING encrypted file
# secrets/nixos.yaml (alongside qwen_openai_key / openrouter_api_key), added
# by the owner in ONE sops sitting (runbook §3.5).
#
# ⚠ ACTIVATION ORDERING (read before deploying): because secrets/nixos.yaml
# already exists in the git tree, builtins.pathExists cannot gate on the
# presence of the two NEW KEYS inside it (encrypted content is opaque at eval
# time), so the declarations below are UNCONDITIONAL — and sops-nix
# HARD-FAILS activation on a declared-but-missing key (verified against the
# pinned source: repos/sops-nix pkgs/sops-install-secrets/main.go
# recurseSecretKey → "secret … is not valid"). Consequence: the owner's sops
# commit adding BOTH keys (runbook §3.5) MUST land in the git tree BEFORE
# this wiring is deployed (`deploy nixos` / home-manager switch). Nix eval,
# `nix flake check`, and all builds stay green either way — the breakage is
# activation-only, and the runbook + §6 failure table document the recovery
# (add the keys, re-switch).
#
# Both secrets deploy with the sops-nix HM defaults: 0400, owner jacob,
# ~/.config/sops-nix/secrets/<name> — the same landing spot as ssh_sk_pin,
# readable by owner and agent shells alike (agents run AS jacob).
{ ... }:
{
  flake.modules.homeManager.opencode-agent-git =
    { config, ... }:
    {
      sops.secrets = {
        op_agent_sa_token = {
          sopsFile = ./secrets/nixos.yaml;
        };
        op_reviewer_sa_token = {
          sopsFile = ./secrets/nixos.yaml;
        };
      };

      home.sessionVariables = {
        # scripts/agent-git.sh reads the token files from here; use the live
        # sops paths so drift is impossible (shell-ssh-sk pattern).
        OP_AGENT_SA_TOKEN_FILE = config.sops.secrets.op_agent_sa_token.path;
        OP_REVIEWER_SA_TOKEN_FILE = config.sops.secrets.op_reviewer_sa_token.path;
      };
    };
}
