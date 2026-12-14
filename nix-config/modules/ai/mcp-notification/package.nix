# notification-mcp — Nix package for the first-party Pushover notification MCP server.
#
# Mirrors modules/ai/ai-openclaw/mail-mcp-package.nix exactly: nix-filter over the
# monorepo → fetchYarnBerryDeps (shared lockfile ⇒ the SAME hash as homelab-api /
# homelab-ui / proton-mail-mcp — see .opencode/skills/nix-hashes) → rolldown bundle →
# nodejs wrapper. Built for BOTH systems:
#
#   * x86_64-linux — the workstation agent stack (opencode + t3code inheritance);
#     wired in modules/ai/ai-opencode/mcp.nix.
#   * aarch64-darwin — available for openclaw on mini (not wired yet; the owner's
#     phone is the delivery target either way).
#
# The server needs NO build-time secrets: Pushover credentials are env-injected at
# spawn time (`PUSHOVER_USER_KEY_FILE` / `PUSHOVER_TOKEN_FILE` pointers, mirroring the
# systemd failure-notifs handler's _FILE contract).
#
# Credential provenance: the values themselves live in the fleet-shared Pushover pair
# already used by homelab-failure-notifs. The workstation leg reads its OWN sops file
# (modules/ai/mcp-notification/secrets/nixos.yaml) so the owner can either point both
# keys at the same Pushover values or mint a dedicated application token — her call.
# Until that file exists the opencode server entry is simply absent (pathExists gate,
# the grafana/github/gitguardian pattern).
#
# NOTE: the yarn offline cache FOD is platform-neutral across x86_64/aarch64-linux (one
# shared hash historically). If an aarch64-darwin build reports a mismatch, refresh per
# .opencode/skills/nix-hashes (fakeHash → build → paste `got:`).
{
  self,
  inputs,
  ...
}:
let
  mkNotificationMcp =
    { pkgs }:
    let
      filter = inputs.nix-filter.lib;
      fetcher = pkgs.yarn-berry_4-fetcher;

      src = filter {
        root = self;
        include = [
          (filter.matchName "package.json")
          (filter.matchName "yarn.lock")
          (filter.matchName ".yarnrc.yml")
          ".yarn/patches"
          (filter.matchName "tsconfig.base.json")
          (filter.inDirectory "packages")
        ];
        exclude = [
          (filter.matchExt "test.ts")
        ];
      };

      missingHashes = "${self}/missing-hashes.json";

      yarnOfflineCache = fetcher.fetchYarnBerryDeps {
        inherit src missingHashes;
        hash = "sha256-BXUHh4e5gEzFPHgfn4fu0xMCAJGv+BTleWyZllmwEUo=";
      };
    in
    pkgs.stdenv.mkDerivation {
      pname = "notification-mcp";
      version =
        (builtins.fromJSON (builtins.readFile "${self}/packages/notification-mcp/package.json")).version;

      inherit src yarnOfflineCache missingHashes;

      nativeBuildInputs = [
        pkgs.nodejs_26
        pkgs.yarn-berry
        fetcher.yarnBerryConfigHook
      ];

      YARN_ENABLE_SCRIPTS = "0";

      buildPhase = ''
        runHook preBuild
        yarn workspace notification-mcp build
        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall
        mkdir -p $out/lib $out/bin

        cp -r packages/notification-mcp/dist/bundle $out/lib/bundle

        cat > $out/bin/notification-mcp <<EOF
        #!/bin/sh
        exec ${pkgs.nodejs_26}/bin/node $out/lib/bundle/main.js "\$@"
        EOF
        chmod +x $out/bin/notification-mcp
        runHook postInstall
      '';

      meta = {
        description = "Stdio MCP server exposing one `notify` tool (severity-mapped Pushover delivery to the owner's phone)";
        homepage = "https://pushover.net/api";
        license = pkgs.lib.licenses.mit;
        mainProgram = "notification-mcp";
        platforms = [
          "x86_64-linux"
          "aarch64-darwin"
        ];
      };
    };
in
{
  flake.packages.x86_64-linux.notification-mcp = mkNotificationMcp {
    pkgs = inputs.nixpkgs.legacyPackages.x86_64-linux;
  };

  flake.packages.aarch64-darwin.notification-mcp = mkNotificationMcp {
    pkgs = inputs.nixpkgs.legacyPackages.aarch64-darwin;
  };
}
