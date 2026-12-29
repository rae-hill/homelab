# 1Password MCP servers — Nix packages for the two servers the fleet uses.
#
# 1Password ships ONE official MCP server (the "Environments" relay bundled with the
# desktop app) and it is desktop-app-only: no service-account mode, no headless use
# (verified: the relay binary has no SA-token support and talks to the running app over
# a local IPC socket; upstream docs "Remote-only MCP clients aren't currently
# supported"). Two packages therefore cover the fleet:
#
# 1. `onepassword-mcp` (x86_64-linux — the nixos workstation) — wrapper around the
#    OFFICIAL relay `share/1password/1password-mcp` inside the _1password-gui package
#    (renamed from `onepassword-mcp` in the 8.12.4x release).
#    nixpkgs (26.05/26.11) only patchelfs {1password,1Password-BrowserSupport,
#    1Password-LastPass-Exporter,op-ssh-sign}, so the stock relay is unrunnable on NixOS
#    ("Could not start dynamically linked executable"); this derivation patches
#    interpreter+rpath and exposes it under the upstream-documented bin names.
#    Transport: stdio. Auth: the RUNNING desktop app (Settings → Developer →
#    "Integrate with MCP clients"); the relay verifies its parent process binary
#    (root-owned store paths pass; user-writable installs are rejected — upstream
#    community reports). Scope: manages 1Password Developer Environments
#    (list/create environments, append variables, mount local .env files) and NEVER
#    returns secret values to the client. Consumed by opencode
#    (modules/ai/ai-opencode/mcp.nix) and — through opencode config inheritance — by
#    t3code (see docs/mcp-servers.md).
#
# 2. `onepassword-mcp-sa` (aarch64-darwin for mini + x86_64-linux for verification) —
#    the community @takescake/1password-mcp npm artifact (Apache-2.0, SLSA provenance,
#    built on the official @1password/sdk WASM core): the only maintained MCP server
#    that authenticates with a SERVICE ACCOUNT TOKEN (OP_SERVICE_ACCOUNT_TOKEN), which
#    is the only option on headless hosts. stdio transport; vault/item tools with
#    metadata-by-default reads (values only via opt-in `reveal`), op_run injection, and
#    an OP_MCP_ALLOWED_VAULTS allowlist fence. Consumed by openclaw on mini
#    (modules/ai/ai-openclaw/service.nix — gated behind onepasswordMcpEnabled until the
#    owner provisions vault+SA; docs/1password-agent-integration.md).
#    Packaging mirrors modules/ai/ai-openclaw/package.nix: published tarball + vendored
#    prod-only lockfile (the tarball ships none) + dontNpmBuild (dist/ is prebuilt).
#
# Bumping the SA server: change `saVersion`, refresh the src hash
# (`nix hash file` on the registry tarball), regenerate the vendored lockfile
# (strip devDependencies+scripts from the published package.json, then
# `npm install --package-lock-only --ignore-scripts`), refresh npmDepsHash via the
# fakeHash flow. The relay wrapper needs no bumping — it tracks pkgs._1password-gui,
# so it always matches the desktop app installed on the host.
{
  inputs,
  lib,
  ...
}:
let
  pkgsFor =
    system:
    import inputs.nixpkgs {
      inherit system;
      config.allowUnfree = true; # _1password-gui is unfree
    };

  saVersion = "5.1.1";

  mkOnepasswordMcp =
    { pkgs }:
    let
      gui = pkgs._1password-gui; # SAME package the host's programs._1password-gui installs
    in
    pkgs.runCommand "onepassword-mcp-${gui.version}"
      {
        nativeBuildInputs = [ pkgs.patchelf ];
        meta = {
          description = "Official 1Password Environments MCP relay (desktop-app-bundled), patched for NixOS";
          homepage = "https://www.1password.dev/environments/mcp-server";
          license = lib.licenses.unfree;
          mainProgram = "1password-mcp";
          platforms = [ "x86_64-linux" ];
        };
      }
      ''
        install -Dm755 "${gui}/share/1password/1password-mcp" "$out/bin/1password-mcp"
        ln -s "$out/bin/1password-mcp" "$out/bin/onepassword-mcp"
        patchelf "$out/bin/1password-mcp" \
          --set-interpreter "$(cat ${pkgs.stdenv.cc}/nix-support/dynamic-linker)" \
          --set-rpath "${
            lib.makeLibraryPath [
              pkgs.glibc
              (lib.getLib pkgs.stdenv.cc.cc)
            ]
          }:${gui}/share/1password"
      '';

  mkOnepasswordMcpSa =
    { pkgs }:
    pkgs.buildNpmPackage {
      pname = "onepassword-mcp-sa";
      version = saVersion;

      src = pkgs.fetchurl {
        url = "https://registry.npmjs.org/@takescake/1password-mcp/-/1password-mcp-${saVersion}.tgz";
        hash = "sha256-+t6XuQwFvZT00Wj5NtZfbl51hG3dpMvSxdt3satTprE=";
      };

      postPatch = ''
        # The npm artifact ships NO package-lock.json. Vendor a PROD-ONLY lockfile
        # (5 packages: @1password/sdk[-core], @modelcontextprotocol/{core,server}, zod —
        # all pure JS/WASM, no platform-specific optional deps) plus the matching
        # devDeps/scripts-stripped package.json, so `npm ci` sees manifest and lock in
        # sync and never reaches for devDependencies (ENOTCACHED offline). Keeping
        # devDeps out of BOTH keeps the deps FOD hash platform-independent (no
        # lightningcss/fsevents/*-darwin-arm64 entries), so the SAME npmDepsHash works
        # on x86_64-linux and aarch64-darwin (mini).
        cp ${./onepassword-mcp-sa-5.1.1.package-lock.json} package-lock.json
        cp ${./onepassword-mcp-sa-5.1.1.package.json} package.json
        chmod u+w package-lock.json package.json
      '';

      npmDepsHash = "sha256-EnFlyR9Rfw91YOrlKht81irgbfG0/VF0V3WSqqcEDCo=";

      npmInstallFlags = [
        "--omit=dev"
        # @modelcontextprotocol/server has an optional peer on @modelcontextprotocol/client
        # (a devDep). npm 7+ auto-installs peers, which would reach for the client packument
        # that the prod-only cache never fetched (ENOTCACHED). legacy-peer-deps disables
        # that auto-resolution — same fix as modules/ai/ai-openclaw/package.nix.
        "--legacy-peer-deps"
      ];
      # Vendored lockfile is prod-only; the prune step would re-resolve devDeps
      # against packuments the deps FOD never fetched (same as the openclaw package).
      dontNpmPrune = true;
      # The npm artifact ships prebuilt dist/; never run `npm run build`.
      dontNpmBuild = true;

      nodejs = pkgs.nodejs_26; # engines: node >=20; same runtime as proton-mail-mcp on mini

      nativeBuildInputs = [ pkgs.makeWrapper ];

      postInstall = ''
        # Replace the env-node bin stub with a wrapper pinned to our nodejs.
        rm -f "$out/bin/1password-mcp"
        makeWrapper ${lib.getExe pkgs.nodejs_26} "$out/bin/1password-mcp" \
          --add-flags "$out/lib/node_modules/@takescake/1password-mcp/dist/index.js"
      '';

      meta = {
        description = "Community 1Password MCP server for service-account (headless) use";
        homepage = "https://github.com/CakeRepository/1Password-MCP";
        license = lib.licenses.asl20;
        mainProgram = "1password-mcp";
      };
    };
in
{
  # Workstation relay (official, desktop-app-backed).
  flake.packages.x86_64-linux.onepassword-mcp = mkOnepasswordMcp {
    pkgs = pkgsFor "x86_64-linux";
  };

  # SA-token server: darwin build is mini's; the linux one exists so the
  # platform-neutral npmDepsHash can be computed/verified off-mini.
  flake.packages.x86_64-linux.onepassword-mcp-sa = mkOnepasswordMcpSa {
    pkgs = pkgsFor "x86_64-linux";
  };
  flake.packages.aarch64-darwin.onepassword-mcp-sa = mkOnepasswordMcpSa {
    pkgs = pkgsFor "aarch64-darwin";
  };
}
