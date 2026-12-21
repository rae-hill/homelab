# Self-hosted GitHub Actions runner on the workstation
# (docs/agentic-cicd-plan.md §9 option (d), owner decision 2026-12-19).
#
# WHY THIS HOST: the deploy job builds the whole fleet with morph. GitHub-hosted
# runners lack the warm store — every first-party derivation (homelab-ui/
# homelab-api node bundles, wrappers, the aarch64 praeconinus cross-build)
# would build cold, plausibly 1–3 h per deploy and burn private-repo minutes.
# The workstation already hosts the 24/7 T3 server and a warm machine-wide
# /nix/store, so morph runs locally and closures go out over LAN/tailnet.
# The GitHub-hosted cold path stays available as an escape hatch: flip
# `runs-on` in .github/workflows/deploy.yml to `ubuntu-latest`.
#
# HARDENING (plan §9 + §10.3 — `ghrunner` runs merged-main code):
#   - dedicated non-wheel user with NO extraGroups at all (so not in
#     `deploy-token-broker` — that socket is jacob-only);
#   - **no sudo grant of any kind** (see "NO SUDO" below) and no setuid
#     helpers on the runner's PATH;
#   - every sandbox knob stays at the nixpkgs module's hardened default —
#     PrivateDevices/PrivateMounts/PrivateUsers/PrivateTmp on,
#     ProtectSystem=strict, ProtectHome on (so /home/jacob is invisible),
#     NoNewPrivileges on, empty CapabilityBoundingSet;
#   - ephemeral = true: one job per registration, state wiped between jobs
#     (no cross-job state on a shared workstation).
#
# NO SUDO — why the Tailscale GitHub Action is NOT used (plan §17.2 D4):
# the action's Linux install path is unconditional `sudo cp` of its own
# downloaded tarball payload to /usr/local/bin/tailscale{,d}, followed by
# `sudo -e`execution of those paths (action src/main.ts `installTailscaleLinux`
# and `installCachedBinaries`; `startTailscaleDaemon`/`connectToTailscale` use
# `sudo -E`). Pinning the source or destination cannot make that safe: the
# CONTENT is whatever the action resolves at run time, so any sudoers rule that
# lets it install is a root route for merged-main code (the round-1 review's
# F4 finding). The workflow therefore does the same workload identity
# federation inline, with **userspace networking**:
#     tailscaled --tun=userspace-networking --state=mem: --socket=…
# which needs no TUN device, no capabilities and no root; ssh/scp reach the
# tailnet through `tailscale nc` as an ssh ProxyCommand. This restores the
# plan's original "no sudo" hardening claim for §9.
#
# GITHUB-ACTION COMPATIBILITY: none needed. The runner unit keeps the module
# defaults; the only override is a tighter UMask.
#
# NIX DAEMON: builds run through the daemon (`nix build`/`nix develop` as
# ghrunner need allowed-users membership) — ghrunner is NOT added to
# trusted-users: the deploy path evaluates the reviewed merged flake and needs
# no root-configured substituter or hook authority (plan §10.3 residual).
{ ... }:
{
  flake.modules.nixos.github-runner =
    {
      lib,
      pkgs,
      ...
    }:
    let
      # Registration credential — see the SOLVENCY note below. Path is stable;
      # the value is provisioned by the owner (sops or a plain 0400 root file).
      tokenFile = "/run/secrets/github-runner-token";

      runnerUser = "ghrunner";
      runnerGroup = "ghrunner";
    in
    {
      users.groups.${runnerGroup} = { };

      users.users.${runnerUser} = {
        isSystemUser = true;
        group = runnerGroup;
        description = "GitHub Actions self-hosted runner (deploy workflow)";
        home = "/var/lib/github-runner";
        createHome = true;
        # No extraGroups — in particular NOT deploy-token-broker, NOT wheel.
        extraGroups = [ ];
      };

      # nix-daemon access for BUILDING as ghrunner (allowed-users gate; not
      # trusted-users — see the header).
      nix.settings.allowed-users = [ runnerUser ];

      services.github-runners.homelab = {
        enable = true;
        url = "https://github.com/rae-hill/homelab";
        name = "nixos-homelab";
        user = runnerUser;
        group = runnerGroup;
        # Label the workflow targets: runs-on: [self-hosted, homelab].
        # The module always adds the default labels (self-hosted, Linux, X64).
        extraLabels = [ "homelab" ];
        # One job per registration: state wiped between jobs.
        ephemeral = true;
        # `--replace` (nixpkgs github-runner/options.nix:171, applied at
        # service.nix:180). WITHOUT it, registering a runner whose name already
        # exists on GitHub fails configure.sh with
        #   "A runner exists with the same name nixos-homelab."
        # and — because the unit is Restart=on-success, so an ExecStartPre
        # failure is NOT retried — the service then sits in `failed`
        # indefinitely. Recovery needs an API delete of the stale registration
        # plus a manual restart. This happened TWICE on 2026-12-20 (runner ids
        # 25 and 34), both after a workflow run was cancelled: an ephemeral
        # runner cancelled mid-job can leave its GitHub-side registration behind
        # while unconfigure.sh has already wiped the local state, so the next
        # configure hits the name conflict. Registration here is
        # one-workstation-one-runner, so replacing by name is strictly better
        # than failing, and it removes a recurring manual-cleanup step.
        replace = true;
        # Registration credential path (see SOLVENCY).
        tokenFile = tokenFile;
        # Token contents: a fine-grained PAT (`github_pat_…`, read & write on
        # repository self-hosted runners) so ephemeral re-registration keeps
        # working; a bare registration token expires in 1 h and breaks the
        # second job.
        tokenType = "access";
        # Binaries the workflow needs beyond the module's defaults
        # (bash/coreutils/git/gnutar/gzip + nix):
        #   - openssh: morph shells out to `ssh`/`scp` for the deploy and
        #     nix-copy-closure (the devshell does not put openssh on PATH);
        #   - tailscale: the root-free userspace tailscaled/tailscale pair
        #     (see NO SUDO above);
        #   - curl + jq: fetch and parse the GitHub OIDC token for workload
        #     identity federation.
        extraPackages = with pkgs; [
          openssh
          tailscale
          curl
          jq
        ];
        serviceOverrides = {
          # Nothing is relaxed relative to the module's hardening defaults
          # (PrivateDevices/PrivateMounts/PrivateUsers/PrivateTmp on,
          # ProtectSystem=strict, ProtectHome on, NoNewPrivileges on, empty
          # CapabilityBoundingSet). Only the umask is tightened.
          UMask = "0077";
        };
      };

      # SOLVENCY: the token file must exist before the unit starts, or the
      # service restart-loops. Two supported provisioning mechanisms:
      #   (a) sops (owner, preferred — this repo's secret path):
      #       the pathExists-gated sops.secrets.github_runner_token
      #       declaration ALREADY LIVES in system-configs/nixos/deploy.nix
      #       (host-nixos-deploy module); the owner only creates the secret
      #       file system-configs/nixos/secrets/github-runner.yaml with key
      #       github_runner_token (docs/deploy-runbook.md step C) — eval stays
      #       green before and after, exactly like step_deploy_oidc_client_secret.
      #   (b) a plain root-owned 0400 file (test/bring-up only):
      #       install -m 0400 /dev/null /run/secrets/github-runner-token
      #       — root filesystem is tmpfs-backed for /run, so this vanishes on
      #       reboot; use (a) for a persistent runner.
      systemd.services.github-runner-homelab = {
        # Wait for a provisioned token rather than crash-looping. The module's
        # ExecStartPre reads the file; a missing file makes configure fail.
        unitConfig.ConditionPathExists = tokenFile;
      };
    };
}
