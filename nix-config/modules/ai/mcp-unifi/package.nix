# UniFi MCP servers (Network + Protect) — HARD READ-ONLY stdio wrappers.
#
# Upstream: sirkirby/unifi-mcp, rev 8c3cca18bf = main 2026-12-14, vendored at
# repos/unifi-mcp (pin: repos/reference-repos.json). Only the two apps the
# homelab runs are packaged:
#
#   * Network — client/device/VLAN/firewall/traffic-flow/stat reads; the
#     network half of the "correlate UniFi logs with Grafana RADIUS logs"
#     diagnosis loop (docs/unifi-mcp.md §1).
#   * Protect — camera/sensor/event/alarm reads; the Protect half.
#
# The monorepo also ships access, drive, innerspace, api and sitemanager
# servers. sitemanager is the ONLY app that talks to api.ui.com (the UniFi
# cloud); network/protect production code talks only to the configured
# console (unifi-core). Deploying exactly network+protect keeps the servers
# cloud-free: no telemetry, no api.ui.com, and no subprocess/eval/exec in
# their production paths (security analysis by the Controller, 2026-12-14).
#
# READ-ONLY ENFORCEMENT — three independent layers, pinned by the launchers
# below and NOT env-overridable:
#
#   1. `UNIFI_<SERVER>_READ_ONLY=true` — the native upstream gate
#      (repos/unifi-mcp packages/unifi-core/src/unifi_core/policy_gate.py:
#      "Read-only mode denies every non-read action, whatever the policy
#      gates say"). This is the real fence — refusal happens at call time.
#   2. `UNIFI_POLICY_CREATE/UPDATE/DELETE=false` — the global policy gates
#      (same module, three-level hierarchy). Belt-and-suspenders: even a
#      hypothetical read-only regression leaves mutations denied by default.
#   3. `UNIFI_TOOL_PERMISSION_MODE=confirm` pinned + `UNIFI_AUTO_CONFIRM`
#      unset — a mutation that somehow reached the preview stage could never
#      auto-confirm.
#
# PACKAGING CHOICE — upstream-uv.lock-driven wheelhouse FOD, the same pattern
# as modules/ai/mcp-gitguardian. The apps require Python >=3.13 and their
# locked closure is AHEAD of nixpkgs 26.05/26.11 (mcp 2.2.0 vs nixpkgs 1.26.0,
# aiounifi 95 vs 90, uiprotect 16.16.1 vs 10.4.1, cryptography 50.0.1,
# pydantic 2.14.3), so a nixpkgs python-modules composition would mean
# maintaining forks of the whole UniFi + MCP stack. Instead:
#
#   1. `<pname>-wheels` — FOD that runs `uv export --frozen --package <app>`
#      over the pinned source's uv.lock and pip-downloads every locked
#      THIRD-PARTY runtime wheel (hash-verified against the lock; dev groups
#      excluded, Windows-only marker deps skipped on Linux). ONE hash covers
#      that closure; a bump = refreshed hashes.
#   2. The app wheel comes from PyPI (format = "wheel", exact SRI hash), and
#      preInstall installs the wheelhouse plus the two first-party workspace
#      members (unifi-core, unifi-mcp-shared — also PyPI wheels at the exact
#      versions uv.lock resolves) into the same $out via the PyPA `installer`.
#      No dependency resolution ever runs, so the lock is the dependency
#      source of truth and the pyproject floors never touch nixpkgs.
#
# `--no-emit-workspace` is what drops the three first-party workspace members
# from the exported requirement file — they are installed from PyPI instead,
# keeping the FOD closure purely third-party.
#
# Python: pin python313 — it satisfies requires-python >=3.13 and matches the
# lock's `python_full_version < '3.14'` resolution branch. nixpkgs 26.11's
# default `python3` is 3.14, which changes the wheelhouse FOD output, so the
# pin is explicit (26.05's `python3` happened to be 3.13.18).
#
# `av` — the ONE wheel NOT taken from the wheelhouse (Protect only).
# uiprotect imports `av` (PyAV) for its stream layer, and PyPI's av 17.0.1
# manylinux wheel is an auditwheel-REPAIRED build: bundled ffmpeg/gnutls
# copies travel in a sibling `av.libs/` directory that only the TOP-LEVEL
# extension modules can reach, via `$ORIGIN/../av.libs`. The bundled libs
# themselves carry NO RPATH (verified on the pristine wheel, not a nix
# artifact), so their own transitive deps must resolve from the system — and
# the bundle is INCOMPLETE: `libavformat` needs `libz.so.1`, which auditwheel
# does not bundle (it is on the policy allowlist). At Protect spawn that died
# with `ImportError: libgnutls-…so: cannot open shared object file` — the
# first unresolved dep to be reported (network never imports av at all).
# FIX: `av` is DROPPED from the uv export (`--no-emit-package av`) and taken
# from nixpkgs instead — python313Packages.av (19.0.1 in 26.11; the lock
# pins 17.0.1), built against nix ffmpeg/gnutls with ordinary store RPATHs.
# It enters the closure via buildPythonApplication's `dependencies` →
# site.addsitedir in the wrapper. Compatibility with av 19 is smoke-tested at
# build time: protect's postInstall explicitly imports uiprotect and
# uiprotect.stream (stream.py imports av at module load and wraps
# av.FFmpegError) against the installed closure. The network app takes no
# exclusions and keeps the uv.lock-pinned wheelhouse closure.
#
# Secrets (runbook: docs/unifi-mcp.md §4). The launchers resolve credentials
# in this order:
#
#   a. UNIFI_<SERVER>_USERNAME / _PASSWORD already in env — passthrough for
#      manual runs/tests;
#   b. UNIFI_<SERVER>_USERNAME_FILE (read by the launcher — upstream has no
#      file form for usernames) and UNIFI_<SERVER>_PASSWORD_FILE (handed to
#      upstream, which reads it itself; docs/credential-providers.md) —
#      opencode's MCP `environment` points both at HM sops secret paths;
#   c. the HM sops-nix default paths (~/.config/sops-nix/secrets/<name>) as a
#      fallback for manual runs.
#
# Console host defaults to the BARE hostname unifi.plato-splunk.media (NO
# scheme — the app composes https://{host}:{port} itself and a scheme-prefixed
# host fails DNS as name_not_resolved) and stays overridable via
# UNIFI_<SERVER>_HOST (documented fallback: the gateway address, bare).
# TLS verification is pinned ON by default
# (UNIFI_<SERVER>_VERIFY_SSL=true, overridable for a lab self-signed console);
# the owner console presents a Let's Encrypt certificate, so certificate
# pinning (UNIFI_<SERVER>_SSL_FINGERPRINT) is deliberately NOT used.
#
# Bumping: change the per-app version + PyPI URL/hash, refresh the wheelhouse
# `outputHash` with the fakeHash flow, re-run the stdio smoke test
# (docs/unifi-mcp.md §6), and re-check the tool catalogue against
# ai-opencode/permissions.nix.
{
  inputs,
  lib,
  config,
  ...
}:
let
  pkgsFor = system: import inputs.nixpkgs { inherit system; };

  unifiVersion = "8c3cca18bf187a410b3181cf7b6809f2d3034f12";

  # First-party workspace members excluded from the uv export by
  # --no-emit-workspace, pinned to the exact versions uv.lock resolves.
  firstPartyWheels =
    { pkgs }:
    [
      (pkgs.fetchurl {
        url = "https://files.pythonhosted.org/packages/27/30/cfbc9dc2ba96cafbdcabd303f41ae7b94691c97c9a4a9edaca432454f302/unifi_core-0.4.126-py3-none-any.whl";
        hash = "sha256-423OK26Dfozak6jzw6y/JNaVxl1qNytoPi5tL5sjLjw=";
      })
      (pkgs.fetchurl {
        url = "https://files.pythonhosted.org/packages/21/d1/87c24cccfdc1d52ceab6df3cfe13c7ede04e65e7ae1bc31f880d8296aa69/unifi_mcp_shared-0.6.59-py3-none-any.whl";
        hash = "sha256-apgxCTWNXuJIDtxCpjujLa8rQ8UnFozmOi+ZCPNaGQA=";
      })
    ];

  # pkgs -> derivation, so the same spec serves the flake packages below.
  mkUnifiMcp =
    {
      pkgs,
      pname,
      version,
      appWheelUrl,
      appWheelHash,
      appPackage,
      appModule,
      wheelsHash,
      # uv package names to DROP from the locked wheelhouse because a
      # nix-native build replaces them (see the `av` note in the header).
      excludePackages ? [ ],
      # Extra modules imported by an explicit postInstall smoke check (protect
      # adds uiprotect, which imports PyAV at module load — av compatibility).
      extraImportsCheck ? [ ],
      # nix-native python deps, added to the wrapper's sys.path via
      # buildPythonApplication's `dependencies` — empty for the network app so
      # its closure stays byte-identical to the shipping build.
      nativeDeps ? [ ],
      description,
    }:
    let
      python = pkgs.python313;
      firstParty = firstPartyWheels { inherit pkgs; };

      src = pkgs.fetchFromGitHub {
        owner = "sirkirby";
        repo = "unifi-mcp";
        rev = unifiVersion;
        hash = "sha256-VPHVSPnaoUxA8tuK5JXyCPEy2on/memsVlB1YVV/mdc=";
      };

      # Extra `--no-emit-package <name>` flags. The interpolation sits
      # INLINE before `--output-file` with a before/after payload that is
      # exactly empty when `excludePackages` is empty, so an app with no
      # exclusions (network) keeps a byte-identical uv command.
      noEmitArgs = lib.concatMapStrings (p: "--no-emit-package ${p} \\\n            ") excludePackages;

      # FOD: every locked THIRD-PARTY runtime wheel, exactly as upstream's
      # uv.lock pins it (pip hash-verifies each one against the lock).
      wheels = pkgs.stdenvNoCC.mkDerivation {
        pname = "${pname}-wheels";
        inherit version src;
        nativeBuildInputs = [
          pkgs.uv
          python
          python.pkgs.pip
        ];
        buildPhase = ''
          runHook preBuild
          export HOME="$TMPDIR"
          export UV_CACHE_DIR="$TMPDIR/uv-cache"
          export UV_LINK_MODE=copy
          export UV_PYTHON_DOWNLOADS=never
          uv export --frozen --package ${appPackage} --no-dev \
            --no-emit-project --no-emit-workspace \
            ${noEmitArgs}--output-file "$TMPDIR/requirements.txt"
          runHook postBuild
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p "$out"
          # `pip wheel` rather than `pip download`: antlr4-python3-runtime
          # (an omegaconf dependency) publishes an sdist ONLY, so it must be
          # built into a wheel here. Build isolation is left ON so pip fetches
          # setuptools/wheel for that one build; every runtime file is still
          # verified against the uv.lock hashes (pip enforces them because the
          # `uv export` requirement file carries them), and the built wheel
          # lands in the FOD output like the rest.
          pip wheel \
            --no-deps --no-cache-dir \
            --requirement "$TMPDIR/requirements.txt" \
            --wheel-dir "$out"
          runHook postInstall
        '';
        # Nothing to fix up in a wheel archive; skipping fixup keeps the
        # output hash independent of fixup-phase drift.
        dontFixup = true;
        outputHashMode = "recursive";
        outputHashAlgo = "sha256";
        outputHash = wheelsHash;
      };
    in
    python.pkgs.buildPythonApplication {
      inherit pname version;
      format = "wheel";
      src = pkgs.fetchurl {
        url = appWheelUrl;
        hash = appWheelHash;
      };

      # Every runtime dependency comes from the locked wheelhouse installed in
      # preInstall — except any `nativeDeps`, which nixpkgs builds against
      # system libraries (the `av` case) and which enter the closure through
      # `dependencies` → the wrapper's site.addsitedir call. The install
      # prefix's pythonPath stays otherwise empty and the PyPA `installer`
      # never consults the wheel METADATA floors: the lock file is the
      # dependency source of truth.
      dependencies = nativeDeps;
      # nixpkgs' pythonRuntimeDepsCheckHook cross-checks the wheel's
      # Requires-Dist against the (deliberately empty) nixpkgs dependency list
      # and runs BEFORE preInstall's wheelhouse install — the lock file, not
      # nixpkgs, is this package's dependency source of truth, and
      # pythonImportsCheck below is the stronger end-to-end proof (it imports
      # the real module tree against the installed wheelhouse).
      dontCheckRuntimeDeps = true;

      # Install the locked third-party wheels into $out ahead of the app's own
      # wheel: the default wheel install phase runs `runHook preInstall`
      # first, then installs src with `python -m installer`. Same installer,
      # same prefix — one merged site-packages.
      #
      # The two FIRST-PARTY wheels are unpacked instead of installed: upstream
      # published them with a non-canonical `.dist-info` directory name
      # (`unifi_core-0.4.126.dist-info` where installer 1.0.0 canonicalizes
      # the project name to `unifi-core-…` and refuses the mismatch). The
      # contents are plain Python packages, so a direct unpack into
      # site-packages is equivalent for import purposes.
      preInstall = ''
        for wheel in ${wheels}/*.whl; do
          ${python.interpreter} -m installer \
            --prefix "$out" --executable "${python.interpreter}" "$wheel"
        done
        site_packages="$out/${python.sitePackages}"
        for wheel in ${lib.concatStringsSep " " firstParty}; do
          ${pkgs.unzip}/bin/unzip -q -o "$wheel" -d "$site_packages"
        done
      '';

      pythonImportsCheck = [
        appModule
        "unifi_core"
        "unifi_mcp_shared"
      ];

      # Explicit build-time smoke test for extra modules that depend on
      # nativeDeps (e.g. uiprotect.stream importing PyAV): postInstall runs
      # unconditionally in installPhase, independent of doCheck = false.
      postInstall = lib.optionalString (extraImportsCheck != [ ]) ''
        echo "Checking imports: ${lib.concatStringsSep " " extraImportsCheck}"
        PYTHONPATH="$out/${python.sitePackages}:${
          lib.concatMapStringsSep ":" (d: "${d}/${python.sitePackages}") nativeDeps
        }" ${python.interpreter} -c 'import ${lib.concatStringsSep ", " extraImportsCheck}'
      '';

      # Upstream's suite needs the dev dependency group (pytest plugins,
      # pytest-socket); tests run in upstream CI against the same lock.
      doCheck = false;

      meta = {
        inherit description;
        homepage = "https://github.com/sirkirby/unifi-mcp";
        license = lib.licenses.mit;
        mainProgram = pname;
        # The wheelhouse FOD downloads platform-specific wheels (cp313 +
        # manylinux for pydantic-core/rpds-py/orjson), so the closure is
        # pinned to the platform pair the FOD ran on — workstation-only.
        platforms = [ "x86_64-linux" ];
      };
    };

  # Per-app packaging spec — ONE table drives the flake packages, the two
  # launchers, and the ShellCheck registry, so a bump is a single edit.
  apps = {
    network = {
      pname = "unifi-network-mcp";
      version = "0.58.0";
      wheelUrl = "https://files.pythonhosted.org/packages/9d/b9/b084df7d91b36aa5a699561e74dc4484015f929429cdf951d501106f85cb/unifi_network_mcp-0.58.0-py3-none-any.whl";
      wheelHash = "sha256-7Oy9y16siwDMZyJy22KIG2KxYt4hFi0jGxg5G0tc0D8=";
      module = "unifi_network_mcp";
      # FOD hash over the locked third-party wheelhouse for this app.
      wheelsHash = "sha256-vY+BV341E9q9VZR6Ckua4ININPtalrq3Kqr9aprKTyU=";
      # No native replacements: the network closure stays the uv.lock-pinned
      # wheelhouse set (no exclusions).
      description = "UniFi Network MCP server (uv.lock-pinned closure)";
    };
    protect = {
      pname = "unifi-protect-mcp";
      version = "0.19.0";
      wheelUrl = "https://files.pythonhosted.org/packages/c5/db/c10611c76c6f2dbaf50e077a30c8d9a51908a9b00feb185e81dd2685e418/unifi_protect_mcp-0.19.0-py3-none-any.whl";
      wheelHash = "sha256-S5D8WqwsTNBLNDUuKL4jnqQEa5kqV0DPeUGQTYOdGhU=";
      module = "unifi_protect_mcp";
      # `av` DROPPED from the wheelhouse — see the `av` note in the module
      # header. Built nix-native against nix ffmpeg/gnutls via
      # python313Packages.av (19.0.1 in 26.11; the lock pins 17.0.1) so the
      # auditwheel bundle's missing libz/gnutls RPATH problem never occurs.
      useNativeAv = true;
      # uiprotect imports PyAV at module load; its explicit postInstall import
      # smoke-tests av 19.0.1 compatibility.
      extraImportsCheck = [
        "uiprotect"
        "uiprotect.stream"
      ];
      wheelsHash = "sha256-ucipOdPPl4cy3JBKSNcLXn+tzME1AMOLut2bapWg1Ec=";
      description = "UniFi Protect MCP server (uv.lock-pinned closure)";
    };
  };

  mkApp =
    {
      pkgs,
      spec,
    }:
    mkUnifiMcp {
      inherit pkgs;
      inherit (spec)
        pname
        version
        description
        ;
      appWheelUrl = spec.wheelUrl;
      appWheelHash = spec.wheelHash;
      appPackage = spec.pname;
      appModule = spec.module;
      wheelsHash = spec.wheelsHash;
      excludePackages = lib.optional (spec.useNativeAv or false) "av";
      extraImportsCheck = spec.extraImportsCheck or [ ];
      nativeDeps = lib.optional (spec.useNativeAv or false) pkgs.python313Packages.av;
    };

  # The launcher the agent actually spawns (opencode `mcp.servers.<name>`).
  mkLauncher =
    {
      pkgs,
      server,
    }:
    let
      spec = apps.${server};
      prefix = lib.toUpper server; # NETWORK | PROTECT
      app = mkApp { inherit pkgs spec; };
    in
    config.constants.shell.mkScript pkgs {
      name = "mcp-unifi-${server}";
      text = ''
        # UniFi ${server} MCP launcher — HARD READ-ONLY (docs/unifi-mcp.md).
        # Credentials: env passthrough -> *_USERNAME_FILE/_PASSWORD_FILE
        # (workstation: opencode MCP environment = the HM sops secret paths)
        # -> HM sops-nix default paths. Values enter the exec'd server's env
        # only; they never reach opencode.json, the store or argv.
        if [[ -z "''${UNIFI_${prefix}_USERNAME:-}" ]]; then
          username_file="''${UNIFI_${prefix}_USERNAME_FILE:-$HOME/.config/sops-nix/secrets/unifi_${server}_username}"
          if [[ ! -r "$username_file" ]]; then
            echo "mcp-unifi-${server}: no UniFi ${server} username available." >&2
            echo "mcp-unifi-${server}: set UNIFI_${prefix}_USERNAME or UNIFI_${prefix}_USERNAME_FILE, or" >&2
            echo "mcp-unifi-${server}: provision the sops secrets first (runbook: docs/unifi-mcp.md)." >&2
            exit 1
          fi
          # $(< …) strips the trailing newline sops-nix secret files carry.
          UNIFI_${prefix}_USERNAME="$(< "$username_file")"
          if [[ -z "$UNIFI_${prefix}_USERNAME" ]]; then
            echo "mcp-unifi-${server}: username file $username_file is empty." >&2
            exit 1
          fi
          export UNIFI_${prefix}_USERNAME
        fi
        if [[ -z "''${UNIFI_${prefix}_PASSWORD:-}" && -z "''${UNIFI_${prefix}_PASSWORD_FILE:-}" ]]; then
          password_file="$HOME/.config/sops-nix/secrets/unifi_${server}_password"
          if [[ ! -r "$password_file" ]]; then
            echo "mcp-unifi-${server}: no UniFi ${server} password available." >&2
            echo "mcp-unifi-${server}: set UNIFI_${prefix}_PASSWORD or UNIFI_${prefix}_PASSWORD_FILE, or" >&2
            echo "mcp-unifi-${server}: provision the sops secrets first (runbook: docs/unifi-mcp.md)." >&2
            exit 1
          fi
          # Handed to upstream as a PATH (it reads the file itself), so the
          # password value never enters this process's environment.
          UNIFI_${prefix}_PASSWORD_FILE="$password_file"
          export UNIFI_${prefix}_PASSWORD_FILE
        fi

        # Console target: the owner console by default, overridable (the
        # gateway-address fallback is the documented override — docs/unifi-mcp.md §3).
        # BARE hostname, NO scheme: the app composes https://{host}:{port}
        # itself — a scheme-prefixed host fails DNS as "name_not_resolved"
        # (it tries to resolve the literal "https" token). Diagnosed live
        # 2026-12-19: scheme host = name_not_resolved; bare host connects
        # (UniFi OS proxy auto-detect, LE cert verifies, login OK).
        export UNIFI_${prefix}_HOST="''${UNIFI_${prefix}_HOST:-unifi.plato-splunk.media}"
        export UNIFI_${prefix}_VERIFY_SSL="''${UNIFI_${prefix}_VERIFY_SSL:-true}"
        export UNIFI_${prefix}_SITE="''${UNIFI_${prefix}_SITE:-default}"

        # READ-ONLY POSTURE — HARD-PINNED, not overridable (module header,
        # layers 1-3). Exported unconditionally and after any inherited
        # environment, so an ambient value cannot widen the tool surface.
        export UNIFI_${prefix}_READ_ONLY=true
        export UNIFI_POLICY_CREATE=false
        export UNIFI_POLICY_UPDATE=false
        export UNIFI_POLICY_DELETE=false
        export UNIFI_TOOL_PERMISSION_MODE=confirm
        unset UNIFI_AUTO_CONFIRM
        unset UNIFI_${prefix}_TOOL_PERMISSION_MODE

        # Never drift off stdio: an ambient MCP_PORT / HTTP toggle would move
        # the server to the HTTP transport (and open a listening socket).
        unset UNIFI_MCP_PORT
        unset UNIFI_MCP_HTTP_ENABLED

        exec "${lib.getExe' app spec.pname}" "$@"
      '';
      meta = {
        description = "Read-only UniFi ${server} MCP server launcher (sops credentials, UNIFI_${prefix}_READ_ONLY pinned)";
        homepage = "https://github.com/sirkirby/unifi-mcp";
        license = lib.licenses.mit;
        mainProgram = "mcp-unifi-${server}";
        platforms = [ "x86_64-linux" ];
      };
    };
in
{
  # Upstream apps, pinned (also the base of the launchers below).
  flake.packages.x86_64-linux.unifi-network-mcp = mkApp {
    pkgs = pkgsFor "x86_64-linux";
    spec = apps.network;
  };
  flake.packages.x86_64-linux.unifi-protect-mcp = mkApp {
    pkgs = pkgsFor "x86_64-linux";
    spec = apps.protect;
  };

  # The read-only launchers (opencode `mcp.servers` command targets).
  flake.packages.x86_64-linux.mcp-unifi-network = mkLauncher {
    pkgs = pkgsFor "x86_64-linux";
    server = "network";
  };
  flake.packages.x86_64-linux.mcp-unifi-protect = mkLauncher {
    pkgs = pkgsFor "x86_64-linux";
    server = "protect";
  };

  # ShellCheck gate coverage (checks/shellcheck.nix builds every entry).
  flake.lintedShellScripts =
    map
      (
        server: pkgs:
        mkLauncher {
          inherit server;
          pkgs = pkgsFor pkgs.stdenv.hostPlatform.system;
        }
      )
      [
        "network"
        "protect"
      ];
}
