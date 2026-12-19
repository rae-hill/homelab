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
#     user's shell — but it is in NO group: no wheel, no docker/podman, not
#     `deploy-token-broker` (that socket is jacob-only on the workstation).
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
    { pkgs, ... }:
    {
      users.users.deployer = {
        isNormalUser = true;
        description = "CI fleet deploy login (Tailscale SSH only)";
        # A real home keeps nix from writing into /; ~ is 0700 by default.
        home = "/var/lib/deployer";
        createHome = true;
        shell = pkgs.bashInteractive;
        # No extraGroups: no wheel, no podman, no broker socket access.
        extraGroups = [ ];
        # No authorized keys — access is tailnet-identity only.
        openssh.authorizedKeys.keys = [ ];
      };

      # nix-copy-closure receive (see the header comment — BOTH settings are
      # load-bearing: allowed-users admits the connection, trusted-users stops
      # the daemon downgrading the push's explicit NoCheckSigs).
      nix.settings.allowed-users = [ "deployer" ];
      nix.settings.trusted-users = [ "deployer" ];
    };
}
