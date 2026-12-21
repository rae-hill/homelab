# The CI deploy login (docs/agentic-cicd-plan.md §8.3 item 1).
#
# `deployer` is the account the merge-triggered deploy workflow
# (.github/workflows/deploy.yml → morph deploy/fleet-ci.nix) logs in as on every
# NixOS host. It is reachable ONLY through Tailscale SSH (tailscaled
# authenticates against the tailnet ACL and never consults sshd), so:
#
#   - authorizedKeys is deliberately EMPTY — there is no key to steal, and the
#     `AllowUsers` sshd gate (default [ "jacob" ], aedilis [ "admin" ]) is not
#     even reached on this path (Tailscale SSH bypasses sshd entirely).
#   - It is a NORMAL user (has a login shell) because morph execs remote
#     commands (mktemp-equivalents, nix-store, health checks) through the
#     user's shell. Its ONLY supplementary group is `wheel`, and that
#     membership is an EXECUTION gate, not an authorization grant — see
#     extraGroups below for why it is unavoidable and what keeps it narrow.
#     No docker/podman, and not `deploy-token-broker` (that socket is
#     jacob-only on the workstation).
#
# nix-daemon access: the receive side of morph's push is
# `nix-store --serve --write` (nix 2.34, src/nix/nix-store/nix-store.cc
# `--serve` → AddToStoreNar branch → `store->addToStore(…, NoCheckSigs)`),
# which connects to the LOCAL daemon as `deployer`. Two gates apply:
#
#  1. `nix.settings.allowed-users` — without membership the daemon refuses the
#     connection outright ("cannot connect to daemon").
#  2. **`trusted-users`** — VERIFIED against nix 2.34.9 src/libstore/daemon.cc:
#     an UNTRUSTED client's `dontCheckSigs` is silently downgraded to false
#     ("if (!trusted && dontCheckSigs) dontCheckSigs = false"), after which the
#     store rejects any path without a signature by a trusted key. The targets
#     have NO signing key configured, so a non-trusted `deployer` fails every
#     push with "cannot add path … because it lacks a signature by a trusted
#     key". `allowed-users` alone is therefore NOT sufficient — the plan
#     §8.3/§10.4 wording implies it is (recorded as deviation D3).
#
#     The alternative — targets signing incoming paths with `secret-key-files`
#     + deploying the public key to the builder — adds a root-owned signing key
#     to every host and to CI's distribution path for no security gain.
#     The other alternative, `nix.settings.require-sigs = false`, would also
#     work but weakens signature verification for EVERY user of the host
#     (including substitution), whereas trusted-users is scoped to the one CI
#     identity. So `deployer` joins trusted-users, and the report records the
#     accepted residual: trusted-users can set daemon config options on their
#     connections (substituters, build hooks) — i.e. root-equivalent via the
#     daemon. That is the SAME authority plan §10.3 already concedes to the CI
#     credential ("activation of an arbitrary /nix/store path is
#     root-equivalent"), so it widens nothing beyond the accepted class; the
#     sudoers rule still limits what the login can do OUTSIDE the store.
{ inputs, ... }:
{
  flake.modules.nixos.deployer-user =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      # Rendered sudoers text, used by the assertions below to guarantee that
      # `deployer`'s wheel membership stays an EXECUTION gate and never becomes
      # an authorization grant. A group rule is a line starting with `%`.
      wheelNopasswdRules = lib.filter (
        line: lib.hasPrefix "%" line && lib.hasInfix "wheel" line && lib.hasInfix "NOPASSWD" line
      ) (lib.splitString "\n" config.security.sudo.configFile);
    in
    {
      users.users.deployer = {
        isNormalUser = true;
        description = "CI fleet deploy login (Tailscale SSH only)";
        # A real home keeps nix from writing into /; ~ is 0700 by default.
        home = "/var/lib/deployer";
        createHome = true;
        shell = pkgs.bashInteractive;
        # `wheel` is REQUIRED and is an EXECUTION gate, not a privilege grant.
        #
        # modules/system/system-security.nix sets security.sudo.execWheelOnly,
        # which nixpkgs implements (nixos/modules/security/sudo.nix:294-296) as
        # group = "wheel" with permissions = "u+rx,g+x" — i.e. mode 4710, NO
        # o+x — to keep non-wheel users away from sudo's attack surface
        # (CVE-2021-3156 class). Consequence: a non-wheel user cannot EXECUTE
        # the setuid wrapper at all, so bash skips /run/wrappers/bin/sudo and
        # resolves the nosuid store symlink instead, failing with
        #   "sudo: /run/current-system/sw/bin/sudo must be owned by uid 0 and
        #    have the setuid bit set"
        # That is exactly what the first live CI dry-activate hit on aedilis
        # (2026-12-20) — the closure push, pre-deploy checks and Tailscale SSH
        # auth all succeeded, then activation died here. The sudoers grant in
        # deployer-sudoers.nix was unreachable because the binary could not be
        # executed. Diagnosed live: `sudo -u deployer bash -lc 'command -v sudo'`
        # returned the store symlink even with /run/wrappers/bin FIRST in PATH.
        #
        # Why this does not widen the CI identity in practice:
        #   - WHAT deployer may run is pinned by deployer-sudoers.nix's
        #     Cmnd_Alias DEPLOY_ACTIVATE (activation commands only).
        #   - The stock `%wheel ALL=(ALL:ALL) ALL` rule is unusable by this
        #     account: hashedPassword is unset (locked) and
        #     security.sudo.wheelNeedsPassword is true — asserted below.
        #   - deployer is ALREADY root-equivalent by construction via
        #     nix.settings.trusted-users (see the header): plan §10.3 concedes
        #     that activating an arbitrary /nix/store path is root-equivalent,
        #     so this adds no new capability class.
        extraGroups = [ "wheel" ];
        # No authorized keys — access is tailnet-identity only.
        openssh.authorizedKeys.keys = [ ];
      };

      # nix-copy-closure receive (see the header comment — BOTH settings are
      # load-bearing: allowed-users admits the connection, trusted-users stops
      # the daemon downgrading the push's explicit NoCheckSigs).
      nix.settings.allowed-users = [ "deployer" ];
      nix.settings.trusted-users = [ "deployer" ];

      # The two properties that keep wheel membership narrow for a CI login.
      # Both are asserted so a future convenience change FAILS THE BUILD rather
      # than silently handing the deploy identity blanket root.
      assertions = [
        {
          assertion = config.security.sudo.wheelNeedsPassword;
          message = "deployer-user: `deployer` is in wheel only to satisfy security.sudo.execWheelOnly's 4710 root:wheel sudo wrapper (an execution gate). Setting security.sudo.wheelNeedsPassword = false would turn that into blanket PASSWORDLESS root for the CI deploy login.";
        }
        {
          assertion = wheelNopasswdRules == [ ];
          message = "deployer-user: a %wheel NOPASSWD sudoers rule (${lib.concatStringsSep " | " wheelNopasswdRules}) would give the CI deploy login blanket passwordless root. Scope NOPASSWD to `deployer` explicitly through deployer-sudoers.nix's Cmnd_Alias instead of to the wheel group.";
        }
      ];
    };
}
