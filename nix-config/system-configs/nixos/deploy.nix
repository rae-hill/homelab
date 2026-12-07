# Workstation wiring for the browserless fleet-deploy flow
# (docs/morph-deploy-plan.md §5-§6): enable the OIDC token broker + the
# on-demand cert helper, and declare the shared Kanidm M2M client secret.
#
# The secret file (modules/identity/identity-kanidm/secrets/step-deploy-m2m.yaml,
# key step_deploy_oidc_client_secret) is created at live provisioning
# (docs/deploy-runbook.md — sops is denied to agents). Until it exists in the
# git tree the sops declaration is pathExists-gated inert (sops-nix validates
# sopsFile existence at eval time — same pattern as shell-ssh-sk.nix) and
# clientSecretFile points at a placeholder so eval stays green; the broker then
# fails at runtime with a readable "provision it per runbook" error.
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
    in
    {
      sops.secrets = lib.optionalAttrs hasSecret {
        step_deploy_oidc_client_secret = {
          inherit sopsFile;
          # Readable ONLY by the broker service user (0400 default) — consumers
          # talk to the socket and never see the secret.
          owner = config.services.deploy-token-broker.user;
          group = config.services.deploy-token-broker.user;
        };
      };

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
