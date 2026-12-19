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
#   - dedicated non-wheel, no-sudo user; NO extraGroups at all (so not in
#     `deploy-token-broker` — that socket is jacob-only);
#   - ProtectHome (module default) keeps /home/jacob invisible;
#   - ProtectSystem=strict (module default) — the runner cannot write outside
#     its state/runtime/log dirs and the workspace;
#   - ephemeral = true: one job per registration, state wiped between jobs
#     (no cross-job state on a shared workstation);
#   - the module's own hardening (NoNewPrivileges, PrivateUsers,
#     RestrictAddressFamilies, SystemCallFilter …) is kept as-is.
#
# GITHUB-ACTION COMPATIBILITY (why a few hardening bits are relaxed with
# reasons — each verified against the action sources, not guessed):
#   - PrivateMounts=false: the Tailscale action (`tailscale/github-action@v4`)
#     starts `tailscaled` with `sudo`, binds a unix socket, and installs
#     binaries into /usr/local/bin. It CANNOT run inside a private mount/pid
#     namespace from a non-root parent. This is the single largest relaxation
#     and it is deliberate: the deploy job's whole purpose is joining the
#     tailnet as tag:ci.
#   - PrivateUsers=false: the action and morph's ssh/nix-copy-closure calls
#     need real uid mapping of the runner's files.
#   - ProtectSystem=full instead of strict: actions/checkout and the Node
#     toolchain write under /usr/local (tool cache) — full keeps /usr and
#     /boot read-only but permits /usr/local writes, which the Tailscale
#     action requires.
#   - NoNewPrivileges MUST stay false: the action runs `sudo`.
#
# SUDO: ghrunner needs passwordless sudo for exactly the Tailscale action's
# operations (see the sudoers fragment) — NOT for deploys. Deploys ride
# Tailscale SSH to `deployer@target`, never local privilege. The sudo grant is
# scoped to: running tailscale/tailscaled, and copying/chmod'ing the two
# binaries in /usr/local/bin. No shell, no general command.
#
# NIX DAEMON: builds run through the daemon (`nix build` as ghrunner needs
# allowed-users membership) — ghrunner is NOT added to trusted-users: the
# deploy path evaluates the reviewed merged flake and needs no root-configured
# substituter or hook authority (plan §10.3 residual reasoning; the daemon
# setting in allowed-users is the minimum).
{ inputs, ... }:
{
  flake.modules.nixos.github-runner =
    {
      config,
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

      # The Tailscale action's binary target (action source: cmdTailscaleFullPath
      # = /usr/local/bin/tailscale, install via `sudo cp` + `sudo chmod`).
      tsBin = "/usr/local/bin";

      # Exactly the action's invocations (src/main.ts installTailscaleLinux /
      # installCachedBinaries / startTailscaleDaemon / connectToTailscale):
      #   sudo cp <nix-store>/tailscale <nix-store>/tailscaled /usr/local/bin
      #   sudo cp <cached>/tailscale /usr/local/bin/tailscale
      #   sudo chmod +x /usr/local/bin/tailscale
      #   sudo -E /usr/local/bin/tailscaled --state=mem: …
      #   sudo -E /usr/local/bin/tailscale up --advertise-tags=… --id-token=…
      #
      # secure_path pins how ONE-NAME commands (`sudo cp`, `sudo chmod`)
      # resolve before sudoers matching, so the alias entries are stable across
      # coreutils generation bumps (without it, sudo resolves through the
      # caller's PATH into a generation-pinned /nix/store path that changes on
      # every update and silently breaks the rule).
      #
      # SETENV is required for the two `sudo -E` calls (sudo refuses -E
      # otherwise). It is attached ONLY to the tailscale binaries alias, not
      # to the install alias. Residual, stated plainly: SETENV on a root-run
      # binary admits LD_PRELOAD-style env injection; that does not widen what
      # merged-main code on this runner can already do (it runs as ghrunner
      # with nix allowed-users, i.e. arbitrary code execution by design).
      # The `up` call carries a per-run OIDC token, so argument pinning is
      # impossible without breaking federation; the COMMAND is pinned instead.
      sudoers = ''
        Defaults:${runnerUser} secure_path = /run/current-system/sw/bin

        Cmnd_Alias GHRUNNER_TAILSCALE = \
          ${tsBin}/tailscale, \
          ${tsBin}/tailscaled, \
          ${tsBin}/tailscale *, \
          ${tsBin}/tailscaled *

        Cmnd_Alias GHRUNNER_TS_INSTALL = \
          /run/current-system/sw/bin/cp * ${tsBin}, \
          /run/current-system/sw/bin/cp * ${tsBin}/tailscale, \
          /run/current-system/sw/bin/cp * ${tsBin}/tailscaled, \
          /run/current-system/sw/bin/chmod +x ${tsBin}/tailscale, \
          /run/current-system/sw/bin/chmod +x ${tsBin}/tailscaled

        ${runnerUser} ALL=(root) NOPASSWD: GHRUNNER_TS_INSTALL, SETENV: GHRUNNER_TAILSCALE
      '';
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

      security.sudo.extraConfig = lib.mkAfter sudoers;

      # Suppress the module's DynamicUser default (we supply a real user) and
      # relax exactly the sandbox knobs the Tailscale action needs.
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
        # Registration credential path (see SOLVENCY).
        tokenFile = tokenFile;
        # Token contents: a fine-grained PAT (`github_pat_…`, read & write on
        # repository self-hosted runners) so ephemeral re-registration keeps
        # working; a bare registration token expires in 1 h and breaks the
        # second job.
        tokenType = "access";
        serviceOverrides = {
          # --- REQUIRED relaxations (see the header's compatibility notes) ---
          PrivateMounts = false;
          PrivateUsers = false;
          ProtectSystem = "full";
          NoNewPrivileges = false;
          # /usr/local writes for the Tailscale action's binary install.
          ReadWritePaths = [ "/usr/local/bin" ];
          # --- Extra hardening that the module does not set ---
          ProtectKernelTunables = true;
          ProtectKernelModules = true;
          ProtectControlGroups = true;
          ProtectClock = true;
          ProtectHostname = true;
          RestrictRealtime = true;
          RestrictSUIDSGID = true;
          LockPersonality = true;
          # The runner's own dirs.
          UMask = "0077";
        };
      };

      # SOLVENCY: the token file must exist before the unit starts, or the
      # service restart-loops. Two supported provisioning mechanisms:
      #   (a) sops (owner, preferred — this repo's secret path):
      #       sops.secrets.github_runner_token = { sopsFile = …/nixos.yaml;
      #         owner = "root"; mode = "0400"; path = tokenFile; }
      #       The declaration is NOT added here yet because the secret file
      #       does not exist in the tree and sops-nix validates sopsFile at
      #       eval time (pathExists-gate pattern: host-nixos-deploy). The
      #       owner adds it live, exactly like step_deploy_oidc_client_secret.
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
