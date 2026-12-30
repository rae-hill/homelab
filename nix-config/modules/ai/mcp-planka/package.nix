# planka-mcp — Nix package for the first-party Planka MCP server.
#
# Mirrors modules/ai/mcp-notification/package.nix: nix-filter over the monorepo →
# fetchYarnBerryDeps (shared lockfile ⇒ the same hash as homelab-api / homelab-ui /
# proton-mail-mcp unless yarn.lock resolution changes — refresh per .opencode/skills/nix-hashes)
# → rolldown bundle → nodejs wrapper. Built for BOTH systems:
#
#   * x86_64-linux — workstation opencode + T3 inheritance;
#   * aarch64-darwin — OpenClaw on mini.
#
# The server needs NO build-time secrets: PLANKA_API_KEY_FILE (preferred, sops path) or
# PLANKA_API_KEY is injected at spawn time.
{
  self,
  inputs,
  ...
}:
let
  mkPlankaMcp =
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
        hash = "sha256-6C22+VF5mhkddYrsFb25fdUbiPIA/iER1W7lJnY9RzA=";
      };
    in
    pkgs.stdenv.mkDerivation {
      pname = "planka-mcp";
      version =
        (builtins.fromJSON (builtins.readFile "${self}/packages/planka-mcp/package.json")).version;

      inherit src yarnOfflineCache missingHashes;

      nativeBuildInputs = [
        pkgs.nodejs_26
        pkgs.yarn-berry
        fetcher.yarnBerryConfigHook
      ];

      YARN_ENABLE_SCRIPTS = "0";

      buildPhase = ''
        runHook preBuild
        yarn workspace planka-mcp build
        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall
        mkdir -p $out/lib $out/bin

        cp -r packages/planka-mcp/dist/bundle $out/lib/bundle

        cat > $out/bin/planka-mcp <<EOF
        #!/bin/sh
        exec ${pkgs.nodejs_26}/bin/node $out/lib/bundle/main.js "\$@"
        EOF
        chmod +x $out/bin/planka-mcp
        runHook postInstall
      '';

      meta = {
        description = "Stdio MCP server for Planka ticket management (read/write board tools, API-key auth)";
        homepage = "https://github.com/plankanban/planka";
        license = pkgs.lib.licenses.mit;
        mainProgram = "planka-mcp";
        platforms = [
          "x86_64-linux"
          "aarch64-darwin"
        ];
      };
    };
in
{
  flake.packages.x86_64-linux.planka-mcp = mkPlankaMcp {
    pkgs = inputs.nixpkgs.legacyPackages.x86_64-linux;
  };

  flake.packages.aarch64-darwin.planka-mcp = mkPlankaMcp {
    pkgs = inputs.nixpkgs.legacyPackages.aarch64-darwin;
  };
}
