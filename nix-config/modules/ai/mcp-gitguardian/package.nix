# GitGuardian MCP server — incident-triage wrapper (flake packages `ggmcp` +
# `mcp-gitguardian`).
#
# Packages upstream ggmcp (github.com/GitGuardian/ggmcp, tag v1.0.1) and wraps
# it into a stdio MCP server for the workstation agent stacks
# (docs/mcp-servers.md §4):
#
#   * opencode/t3code on the workstation (modules/ai/ai-opencode/mcp.nix —
#     gated on the HM sops secret existing; runbook: docs/gitguardian-mcp.md),
#     and
#   * openclaw on mini: deliberately NOT wired (mini's agent does not triage
#     GitGuardian incidents — the required "GitGuardian Security Checks" PR
#     context gates merges from the workstation flow only, same reasoning as
#     mcp-github; the gated-block pattern is ready in docs/mcp-servers.md §4.3
#     if that changes), so these packages are x86_64-linux only.
#
# WHY BUILD FROM UPSTREAM SOURCE (not nixpkgs, not a release binary):
# ggmcp is in neither nixpkgs branch (checked repos/nixpkgs-unstable +
# nixpkgs-26.05 pkgs/by-name/gg/ — only ggshield) nor on PyPI (upstream
# PUBLISHING.md: the publish-to-pypi job is `if: false`; distribution is
# GitHub source, uvx-from-git, or the ghcr Docker image). It is a Python ≥3.11
# hatchling project whose core dependency fastmcp~=4.1 is ahead of nixpkgs
# (fastmcp 3.4.7 today) and whose locked closure contains packages nixpkgs
# does not carry at all (fastmcp-slim 4.x). Composing it from
# nixpkgs python-modules would mean maintaining a fastmcp 4.x fork plus a
# cascade of version bumps in-repo against a fast-moving upstream — so instead
# the build is driven by upstream's OWN uv.lock, the exact versions CI tests:
#
#   1. `ggmcp-wheels` — a fixed-output derivation that runs
#      `uv export --frozen` over the pinned source's uv.lock and pip-downloads
#      every locked runtime wheel (hash-verified against the lock; dev groups
#      and the sentry extra excluded; Windows-only marker deps skipped). ONE
#      hash covers the whole dependency closure; a version bump = new tag +
#      refreshed hashes (fakeHash flow), zero nixpkgs chasing.
#   2. `ggmcp` — buildPythonApplication: hatchling builds the wheel from
#      source; the locked wheels install into $out ahead of it via the same
#      PyPA `installer` nixpkgs itself uses (no dependency resolution at all,
#      so the pyproject pins never touch the network or nixpkgs).
#
# The wheelhouse is platform-pinned (cp314-manylinux wheels follow the
# nixpkgs-unstable python3 the FOD runs under) — hence x86_64-linux only,
# which is also the only platform that consumes it. A bump that moves
# nixpkgs' python3 minor version changes the locked wheel selection and the
# FOD hash together (expected; same fakeHash refresh).
#
# Auth (runbook: docs/gitguardian-mcp.md): a GitGuardian PERSONAL ACCESS TOKEN
# with exactly incidents:read + incidents:write. The token scopes are the real
# fence — ggmcp's ScopeFilteringMiddleware HIDES every tool whose
# required_scopes the token lacks (src/gg_api_core/mcp_server.py), so
# revoke_secret (secrets:write), generate_honeytoken (honeytokens:write), the
# share-link tools (incidents:share), scan_secrets (scan), members/teams/
# sources/custom-tags reads and list_honeytokens never reach the agent's tool
# list at all. On top of that, ai-opencode/permissions.nix allowlists ONLY the
# internal-incident READ tools; every triage WRITE (resolve/ignore/reopen/
# assign/severity/tags/comments/code-fix requests) stays ask-gated.
#
# ggmcp reads the token VALUE from GITGUARDIAN_PERSONAL_ACCESS_TOKEN
# (src/gg_api_core/settings.py; no file-path form exists), so — exactly like
# mcp-github — the wrapper reads the FILE and exports the value into the
# exec'd server child's env only: never into opencode.json, the Nix store, or
# the wrapper's argv (docs/mcp-servers.md §4.2). Resolution order:
#
#   a. GITGUARDIAN_PERSONAL_ACCESS_TOKEN already in env — passthrough for
#      manual runs/tests;
#   b. GITGUARDIAN_TOKEN_FILE — the workstation path: opencode's MCP
#      `environment` points it at the HM sops secret's live path;
#   c. the HM sops-nix default path
#      (~/.config/sops-nix/secrets/gg_api_token, repos/sops-nix
#      modules/home-manager/sops.nix `defaultSecretsDir`) as a fallback for
#      manual runs.
#
# The wrapper HARD-PINS the headless posture (PR #19 review — NOT
# env-overridable): `export ENABLE_LOCAL_OAUTH=false` (upstream DEFAULTS TO
# TRUE — unset would let a first tool call with a missing/expired token
# start an interactive browser login flow and silently mint a new PAT; a bad
# token must fail loudly as a 401 instead) and `unset MCP_PORT` (run.py
# flips from stdio to HTTP/gunicorn when MCP_PORT is set — an ambient value
# must not be able to hijack the transport). An ambient-override hang
# hazard is not worth the flexibility. GITGUARDIAN_URL stays overridable
# (the SaaS dashboard, upstream's own default — exported explicitly so an
# on-prem override is a documented env flip, not a code change).
#
# The wrapper script is ShellCheck-gated via constants.shell.mkScript +
# flake.lintedShellScripts (nix-config/lib/shell.nix).
#
# Bumping: change `version` (upstream tags v* via release-please), then
# refresh the src `hash` and the wheelhouse `outputHash` with the fakeHash
# flow. After a bump re-verify the tool names in ai-opencode/permissions.nix against
# src/gg_mcp_server/register_tools.py (upstream renames tools between
# releases), re-run the stdio smoke test (docs/gitguardian-mcp.md §6), and
# check whether nixpkgs caught up with fastmcp 4.x + the ggmcp closure —
# if it ever does, the wheelhouse FOD can be replaced by a plain nixpkgs
# composition.
{
  inputs,
  lib,
  config,
  ...
}:
let
  pkgsFor = system: import inputs.nixpkgs-unstable { inherit system; };

  version = "1.0.1";

  # pkgs -> derivation, so the same spec serves the flake packages below and
  # the repo-wide ShellCheck gate registry (nix-config/lib/shell.nix).
  mkGgmcp =
    { pkgs }:
    let
      python = pkgs.python3;

      src = pkgs.fetchFromGitHub {
        owner = "GitGuardian";
        repo = "ggmcp";
        tag = "v${version}";
        hash = "sha256-Nd6Unm1Dqa/jRpaqUS6AC73KxpfudRQ+YphLpcn56bg=";
      };

      # FOD: the locked runtime wheels, exactly as upstream's uv.lock pins
      # them (hash-verified by pip at download time). uv export skips the dev
      # groups (--no-dev), the project itself (--no-emit-project) and optional
      # extras (none requested); pip then skips Windows-marker deps on Linux
      # and fetches wheels only (--only-binary), so the output is a flat
      # directory of .whl files.
      wheels = pkgs.stdenvNoCC.mkDerivation {
        pname = "ggmcp-wheels";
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
          uv export --frozen --no-dev --no-emit-project \
            --output-file "$TMPDIR/requirements.txt"
          runHook postBuild
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p "$out"
          pip download \
            --no-deps --only-binary :all: --no-cache-dir \
            --requirement "$TMPDIR/requirements.txt" \
            --dest "$out"
          runHook postInstall
        '';
        # Nothing to fix up in a wheel archive; skipping fixup keeps the
        # output hash independent of fixup-phase drift.
        dontFixup = true;
        outputHashMode = "recursive";
        outputHashAlgo = "sha256";
        outputHash = "sha256-vDsHOh+XKhcU2lsmVyVNMncsSroZVC7I8p5YFm8jajM=";
      };
    in
    python.pkgs.buildPythonApplication {
      pname = "ggmcp";
      inherit version src;
      pyproject = true;

      build-system = [ python.pkgs.hatchling ];

      # Every runtime dependency comes from the locked wheelhouse installed in
      # preInstall — nixpkgs' pythonPath stays empty and the PyPA `installer`
      # (nixpkgs' wheel installer — no dependency resolution at all) never
      # consults the wheel METADATA pins (e.g. gunicorn~=27.0): the lock file
      # is the dependency source of truth.
      dependencies = [ ];
      # nixpkgs' pythonRuntimeDepsCheckHook cross-checks the wheel's
      # Requires-Dist against the (deliberately empty) nixpkgs dependency
      # list and runs BEFORE preInstall's wheelhouse install — the lock file,
      # not nixpkgs, is this package's dependency source of truth, and
      # pythonImportsCheck below is the stronger end-to-end proof (it imports
      # the real module tree against the installed wheelhouse).
      dontCheckRuntimeDeps = true;

      # Install the locked wheels into $out ahead of ggmcp's own wheel (the
      # default pypaInstallPhase runs `runHook preInstall` first, then
      # installs dist/*.whl with `python -m installer`). Same installer, same
      # prefix — one merged site-packages.
      preInstall = ''
        for wheel in ${wheels}/*.whl; do
          ${python.interpreter} -m installer \
            --prefix "$out" --executable "${python.interpreter}" "$wheel"
        done
      '';

      pythonImportsCheck = [
        "gg_api_core"
        "gg_mcp_server"
      ];

      # Upstream's suite needs the dev dependency group (pytest plugins, respx,
      # pytest-socket) which the wheelhouse deliberately excludes; tests run in
      # upstream CI against the same lock.
      doCheck = false;

      meta = {
        description = "GitGuardian MCP server for AI-assisted secrets incident remediation";
        homepage = "https://github.com/GitGuardian/ggmcp";
        license = lib.licenses.mit;
        mainProgram = "gg-mcp-server";
        # The wheelhouse FOD downloads platform-specific wheels (cp3XX +
        # manylinux for pydantic-core/rpds-py), so the closure is pinned to
        # the platform pair the FOD ran on — workstation-only by design.
        platforms = [ "x86_64-linux" ];
      };
    };

  mkMcpGitguardian =
    { pkgs }:
    let
      ggmcp = mkGgmcp { inherit pkgs; };
    in
    config.constants.shell.mkScript pkgs {
      name = "mcp-gitguardian";
      text = ''
        # Token resolution: env passthrough -> GITGUARDIAN_TOKEN_FILE
        # (workstation: opencode MCP environment = the HM sops secret path) ->
        # HM sops-nix default path. The VALUE (never the path) goes into the
        # exec'd server's env only: ggmcp reads
        # GITGUARDIAN_PERSONAL_ACCESS_TOKEN and has no file-path form.
        # Runbook: docs/gitguardian-mcp.md.
        if [[ -z "''${GITGUARDIAN_PERSONAL_ACCESS_TOKEN:-}" ]]; then
          token_file="''${GITGUARDIAN_TOKEN_FILE:-$HOME/.config/sops-nix/secrets/gg_api_token}"
          if [[ ! -r "$token_file" ]]; then
            echo "mcp-gitguardian: no GitGuardian API token available." >&2
            echo "mcp-gitguardian: set GITGUARDIAN_PERSONAL_ACCESS_TOKEN or GITGUARDIAN_TOKEN_FILE, or" >&2
            echo "mcp-gitguardian: provision the sops secret first (runbook: docs/gitguardian-mcp.md)." >&2
            exit 1
          fi
          # $(< …) strips the trailing newline sops-nix secret files carry.
          GITGUARDIAN_PERSONAL_ACCESS_TOKEN="$(< "$token_file")"
          if [[ -z "$GITGUARDIAN_PERSONAL_ACCESS_TOKEN" ]]; then
            echo "mcp-gitguardian: token file $token_file is empty." >&2
            exit 1
          fi
          export GITGUARDIAN_PERSONAL_ACCESS_TOKEN
        fi
        # Headless posture — HARD-PINNED, not overridable (PR #19 review):
        # ENABLE_LOCAL_OAUTH=true (upstream's default when unset) would let a
        # first unauthenticated call start an interactive browser login and
        # mint a new PAT; MCP_PORT in the ambient env would flip run.py from
        # stdio to HTTP. An ambient-override hang hazard is not worth the
        # flexibility — both are pinned unconditionally, so a bad token
        # fails loudly as a 401 and the transport is always stdio.
        # GITGUARDIAN_URL stays overridable (documented on-prem flip).
        export ENABLE_LOCAL_OAUTH=false
        unset MCP_PORT
        export GITGUARDIAN_URL="''${GITGUARDIAN_URL:-https://dashboard.gitguardian.com}"
        exec "${lib.getExe' ggmcp "gg-mcp-server"}" "$@"
      '';
      meta = {
        description = "GitGuardian MCP server wrapper (mcp-gitguardian: incidents:read+write PAT from env/file, headless OAuth off)";
        homepage = "https://github.com/GitGuardian/ggmcp";
        license = lib.licenses.mit;
        mainProgram = "mcp-gitguardian";
        platforms = [ "x86_64-linux" ];
      };
    };
in
{
  # Workstation only (opencode + t3code inheritance); no mini/openclaw leg
  # (see header), hence no aarch64-darwin package.
  flake.packages.x86_64-linux.ggmcp = mkGgmcp { pkgs = pkgsFor "x86_64-linux"; };
  flake.packages.x86_64-linux.mcp-gitguardian = mkMcpGitguardian {
    pkgs = pkgsFor "x86_64-linux";
  };

  # ShellCheck gate coverage (checks/shellcheck.nix builds every entry).
  flake.lintedShellScripts = [
    (pkgs: mkMcpGitguardian { pkgs = pkgsFor pkgs.stdenv.hostPlatform.system; })
  ];
}
