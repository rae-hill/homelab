# GitHub MCP server — author-role wrapper (flake package `mcp-github-author`).
#
# Wraps nixpkgs-unstable's github-mcp-server (v1.14.0 today; nixpkgs 26.05/26.11
# carries a stale v1.1.2) into a stdio MCP server for the workstation agent
# stacks (docs/agentic-cicd-plan.md §5, docs/mcp-servers.md §4):
#
#   * opencode/t3code on the workstation (modules/ai/ai-opencode/mcp.nix —
#     gated on the HM sops secret existing; runbook: docs/github-mcp.md), and
#   * openclaw on mini: deliberately NOT wired (plan §5.3 — mini's agent does
#     not open/review PRs; the gated-block pattern is ready in
#     docs/mcp-servers.md §4.3 if that changes), so this package is
#     x86_64-linux only.
#
# Mode/auth (plan §5.1): LOCAL stdio mode (version pinned via nixpkgs, token
# stays on the workstation) with PAT auth (headless — no OAuth browser flow,
# no GitHub App). The wrapper bakes in the least-privilege tool allowlist and
# resolves the token at exec time:
#
# 1. `--tools` (individual-tool allowlist, NOT `--toolsets` — tool-level is
#    strictly tighter; upstream docs/server-configuration.md "Specifying
#    Individual Tools"). AUTHOR role = PR lifecycle only:
#      pull_request_read, create_pull_request, update_pull_request,
#      update_pull_request_branch, list_pull_requests
#    No repo file writes (`push_files` excluded: agent branch pushes go
#    through git/SSH where commit signing + the nano key already apply), no
#    `merge_pull_request` (the owner clicks merge, full stop). Every name
#    verified against the v1.14.0 README tools table AND the v1.14.0 source
#    registry (2026-12-10) — with `--tools` an invalid name fails server
#    startup loudly (pkg/inventory ErrUnknownTools), which is the desired
#    drift behavior on version bumps.
# 2. PAT resolution, in order:
#      a. GITHUB_PERSONAL_ACCESS_TOKEN already in env — passthrough for
#         manual runs/tests;
#      b. GITHUB_PAT_FILE — the workstation path: opencode's MCP
#         `environment` points it at the HM sops secret's live path;
#      c. the HM sops-nix default path
#         (~/.config/sops-nix/secrets/github_pat_author, repos/sops-nix
#         modules/home-manager/sops.nix `defaultSecretsDir`) as a fallback
#         for manual runs.
#    In cases (b)/(c) the wrapper reads the FILE and exports the VALUE as
#    GITHUB_PERSONAL_ACCESS_TOKEN into the exec'd server's env — unlike
#    mcp-grafana (which hands over a _FILE path), github-mcp-server v1.14.0
#    supports only the env VALUE (cmd/github-mcp-server/main.go; no
#    file-path form exists). The value therefore appears in the server
#    child's environment and nowhere else: never in opencode.json, the Nix
#    store, or the wrapper's own argv (docs/mcp-servers.md §4.2).
#
# The PAT scope is the real fence: a fine-grained PAT on the owner account,
# repo-scoped to rae-hill/homelab, PR-lifecycle permissions, NO commit
# statuses and NO workflows (plan §3.2). The `--tools` allowlist is
# UX/context hygiene on top of it.
#
# REVIEWER variant (plan §5.2, phase 2): deliberately NOT built yet — nothing
# declares it (the reviewer stack per plan §6.2 does not exist), and the
# verified v1.14.0 tool table has NO `set_commit_status` tool (zero
# occurrences in the source tree; not in pkg/github/deprecated_tool_aliases.go
# either), so §5.2's reviewer tool list cannot ship verbatim: the
# `agent-review/qwen4-max` commit status needs a different poster (owner
# decision — see docs/github-mcp.md §7). Adding the reviewer wrapper later =
# one more mkMcpGithub call below.
#
# The wrapper script is ShellCheck-gated via constants.shell.mkScript +
# flake.lintedShellScripts (nix-config/lib/shell.nix).
#
# Bumping: track pkgs-unstable.github-mcp-server; after a version bump
# re-verify the allowlisted tool names against the README tools table /
# source registry (upstream consolidates and renames tools — old names only
# survive if listed in deprecated_tool_aliases.go) and re-run the stdio
# smoke test (docs/github-mcp.md §5).
{
  inputs,
  lib,
  config,
  ...
}:
let
  pkgsFor = system: import inputs.nixpkgs-unstable { inherit system; };

  # Author role: PR lifecycle only (see header for exclusions and why).
  authorTools = "pull_request_read,create_pull_request,update_pull_request,update_pull_request_branch,list_pull_requests";

  # pkgs -> derivation, so the same spec serves the flake package below and
  # the repo-wide ShellCheck gate registry (nix-config/lib/shell.nix).
  # Parameterized for the phase-2 reviewer variant (docs/github-mcp.md §7).
  mkMcpGithub =
    {
      pkgs,
      name,
      tools,
      secretName,
    }:
    let
      githubMcpServer = pkgs.github-mcp-server; # nixpkgs-unstable (1.14.0)
    in
    config.constants.shell.mkScript pkgs {
      inherit name;
      text = ''
        # PAT resolution: env passthrough -> GITHUB_PAT_FILE (workstation:
        # opencode MCP environment = the HM sops secret path) -> HM sops-nix
        # default path. The VALUE (never the path) goes into the exec'd
        # server's env only: github-mcp-server reads
        # GITHUB_PERSONAL_ACCESS_TOKEN and has no file-path form.
        # Runbook: docs/github-mcp.md.
        if [[ -z "''${GITHUB_PERSONAL_ACCESS_TOKEN:-}" ]]; then
          pat_file="''${GITHUB_PAT_FILE:-$HOME/.config/sops-nix/secrets/${secretName}}"
          if [[ ! -r "$pat_file" ]]; then
            echo "${name}: no GitHub personal access token available." >&2
            echo "${name}: set GITHUB_PERSONAL_ACCESS_TOKEN or GITHUB_PAT_FILE, or" >&2
            echo "${name}: provision the sops secret first (runbook: docs/github-mcp.md)." >&2
            exit 1
          fi
          # $(< …) strips the trailing newline sops-nix secret files carry.
          GITHUB_PERSONAL_ACCESS_TOKEN="$(< "$pat_file")"
          if [[ -z "$GITHUB_PERSONAL_ACCESS_TOKEN" ]]; then
            echo "${name}: PAT file $pat_file is empty." >&2
            exit 1
          fi
          export GITHUB_PERSONAL_ACCESS_TOKEN
        fi
        exec "${lib.getExe githubMcpServer}" stdio --tools ${lib.escapeShellArg tools} "$@"
      '';
      meta = {
        description = "GitHub MCP server wrapper (${name}: least-privilege --tools allowlist, PAT from env/file)";
        homepage = "https://github.com/github/github-mcp-server";
        license = lib.licenses.mit;
        mainProgram = name;
        platforms = [ "x86_64-linux" ];
      };
    };

  authorArgs = {
    name = "mcp-github-author";
    tools = authorTools;
    secretName = "github_pat_author";
  };
in
{
  # Workstation only (opencode + t3code inheritance); no mini/openclaw leg
  # (plan §5.3), hence no aarch64-darwin package.
  flake.packages.x86_64-linux.mcp-github-author = mkMcpGithub (
    authorArgs // { pkgs = pkgsFor "x86_64-linux"; }
  );

  # ShellCheck gate coverage (checks/shellcheck.nix builds every entry).
  flake.lintedShellScripts = [
    (pkgs: mkMcpGithub (authorArgs // { pkgs = pkgsFor pkgs.stdenv.hostPlatform.system; }))
  ];
}
