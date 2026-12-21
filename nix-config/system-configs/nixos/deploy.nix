# Workstation wiring for the browserless fleet-deploy flow
# (docs/morph-deploy-plan.md §3.7, §4): enable the on-demand cert helper and
# declare its token-signing secrets, plus the (superseded-pending-removal)
# Kanidm M2M client secret the deploy-token-broker still reads.
#
# Token source (2026-12-19): the helper mints tokens LOCALLY with the dedicated
# step-ca JWK provisioner `deploy` via `step ca token --key …`. The two secrets
# in modules/identity/identity-step-ca/secrets/deploy-jwk.yaml are created at
# live provisioning (docs/deploy-runbook.md Phase 1 — sops is denied to
# agents). Until that file exists in the git tree the sops declarations are
# pathExists-gated inert (sops-nix validates sopsFile existence at eval time —
# same pattern as shell-ssh-sk.nix); the helper then fails at runtime with a
# readable "provision it per runbook" error.
#
# The M2M secret below is superseded-pending-removal: the OIDC
# client-credentials path can never produce a step-ca-usable token (Kanidm
# returns an encrypted JWE carrying no iss/aud/sub), so the broker, the M2M
# client and the kanidm-deploy OIDC provisioner retire in a SEPARATE follow-up
# PR. Declared here so this change is independently revertible.
{ inputs, ... }:
{
  flake.modules.nixos.host-nixos-deploy =
    {
      config,
      lib,
      ...
    }:
    let
      sopsFile = ../../modules/identity/identity-kanidm/secrets/step-deploy-m2m.yaml;
      hasSecret = builtins.pathExists sopsFile;
      deployJwkFile = ../../modules/identity/identity-step-ca/secrets/deploy-jwk.yaml;
      hasDeployJwk = builtins.pathExists deployJwkFile;
      runnerTokenFile = ./secrets/github-runner.yaml;
      hasRunnerToken = builtins.pathExists runnerTokenFile;
    in
    {
      sops.secrets =
        lib.optionalAttrs hasSecret {
          step_deploy_oidc_client_secret = {
            inherit sopsFile;
            # Readable ONLY by the broker service user (0400 default) — consumers
            # talk to the socket and never see the secret.
            owner = config.services.deploy-token-broker.user;
            group = config.services.deploy-token-broker.user;
          };
        }
        // lib.optionalAttrs hasDeployJwk {
          # Private JWK (the `deploy` provisioner's signing key) and its
          # password — consumed by the deploy helper running AS JACOB, so
          # jacob 0400, and NOT the default root ownership. Explicit paths
          # (rather than sops-nix's /run/secrets/<name>) because they are
          # constants.deploy.jwk{PrivateKey,Password}Path and are name-bearing
          # in the helper's error messages.
          deploy_jwk_private_key = {
            sopsFile = deployJwkFile;
            owner = "jacob";
            group = "users";
            mode = "0400";
            path = "/run/secrets/deploy-jwk.priv";
          };
          deploy_jwk_password = {
            sopsFile = deployJwkFile;
            owner = "jacob";
            group = "users";
            mode = "0400";
            path = "/run/secrets/deploy-jwk-password";
          };
        }
        // lib.optionalAttrs hasRunnerToken {
          # GitHub Actions self-hosted-runner PAT (fine-grained, "Self-hosted
          # runners: Read and write" on rae-hill/homelab) — created by the OWNER
          # per docs/deploy-runbook.md step C (an agent cannot mint PATs).
          # pathExists-gated exactly like the secrets above: eval stays green
          # pre-provisioning; the owner only creates the secret file. owner
          # root + explicit path match the tokenFile consumed by
          # modules/ai/ai-github-runner, whose unit is ConditionPathExists-
          # gated so it stays inactive (not crash-looping) until this lands.
          github_runner_token = {
            sopsFile = runnerTokenFile;
            owner = "root";
            mode = "0400";
            path = "/run/secrets/github-runner-token";
          };
        };

      # SUPERSEDED-PENDING-REMOVAL (see header): kept enabled so the existing
      # broker keeps running until the follow-up PR removes it WITH its
      # consumers — disabling it here would be a silent, unreviewed teardown.
      services.deploy-token-broker = {
        enable = true;
        clientSecretFile =
          if hasSecret then
            config.sops.secrets.step_deploy_oidc_client_secret.path
          else
            "/run/credentials-not-provisioned/step_deploy_oidc_client_secret";
        # The owner and all agents run as jacob — jacob is the only socket
        # consumer (docs/morph-deploy-plan.md §6 blast-radius note).
        allowedUsers = [ "jacob" ];
      };

      services.deploy-ssh-cert.enable = true;
    };
}
