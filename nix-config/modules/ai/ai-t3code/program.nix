# t3code — package + wrapper override (home-manager side).
#
# pkgs-unstable.t3code builds `t3` (server CLI) and `t3code-desktop` (Electron
# app) from source; the wrapper's enableOpencode puts the same
# pkgs-unstable.opencode (v2.1.4 — T3 requires >= 2.0.18 for full OpenCode 2
# support) on the wrapped binaries' PATH, which is the whole driver wiring:
# T3's managed-local-server mode resolves `opencode` from PATH. enableCodex is
# dropped (opencode is the only allowed driver; see t3code-policy); git/gh stay
# at their true defaults (turn checkpoints + GitHub PR integration). The
# wrapper also bakes in T3CODE_TELEMETRY_ENABLED=false and
# T3CODE_CLOUDFLARED_PATH (nixpkgs cloudflared), so no telemetry and no
# runtime downloads.
#
# See docs/t3code-nixos-plan.md.
{ inputs, ... }:
{
  flake.modules.homeManager.t3code-program =
    { pkgs-unstable, ... }:
    {
      home.packages = [
        # Keep in sync with the override in t3code-service (identical derivation).
        (pkgs-unstable.t3code.override {
          enableOpencode = true;
          enableCodex = false;
        })
      ];
    };
}
