# opencode — MCP servers (home-manager side).
#
# THE declaration point for MCP servers on the workstation. T3 Code needs NO
# separate declaration: its opencode driver spawns `opencode serve` with
# extendEnv:true (repos/t3code v0.1.8, packages/provider-opencode/src/server/
# OpenCodeRuntime.ts), so the agent reads this same
# ~/.config/opencode/opencode.json and inherits every server declared here
# (caveat: a T3 provider config with a custom environment/shadow home would
# break inheritance — leave those settings empty). See docs/mcp-servers.md
# for the cross-stack pattern.
#
# 1password: the OFFICIAL Environments MCP relay bundled with the 1Password
# desktop app, patchelf'd for NixOS by flake package `onepassword-mcp`
# (modules/ai/mcp-1password/package.nix). stdio transport; auth = the RUNNING
# desktop app (Settings → Developer → "Integrate with MCP clients"); the relay
# verifies its parent process binary (root-owned store paths pass). It manages
# 1Password Developer Environments (list/create/rename, append variables,
# mount local .env files) and NEVER returns secret values to the model —
# provisioning without disclosure. Config shape = opencode's native
# `mcp.servers` form, verified against vendored repos/opencode v2.1.4
# (packages/schema/src/mcp.ts LocalConfig: type/command/environment/disabled).
#
# grafana: mcp-grafana (nixpkgs-unstable) wrapped READ-ONLY by flake package
# `mcp-grafana` (modules/ai/mcp-grafana/package.nix — --disable-write +
# curated tool categories + GRAFANA_URL baked in). stdio transport; auth =
# a Grafana Viewer service-account token the wrapper resolves at exec time
# from the HM sops secret `grafana_sa_token` (never inlined here — this file
# lands in the world-readable store opencode.json). The server entry AND the
# sops declaration are gated on the encrypted file existing in the git tree
# (pattern: modules/shell/shell-ssh-sk.nix — sops-nix validates sopsFile at
# eval time, so before provisioning everything stays green and grafana is
# simply absent from opencode.json). Owner runbook: docs/grafana-mcp.md.
#
# github: github-mcp-server (nixpkgs-unstable, v1.14.0) wrapped with the
# AUTHOR-role least-privilege `--tools` allowlist (PR lifecycle only — no
# push_files, no merge_pull_request) by flake package `mcp-github-author`
# (modules/ai/mcp-github/package.nix; plan: docs/agentic-cicd-plan.md §5).
# stdio transport; auth = a fine-grained PAT (repo-scoped, NO commit
# statuses / NO workflows — plan §3.2) the wrapper reads at exec time from
# the HM sops secret `github_pat_author` and exports as
# GITHUB_PERSONAL_ACCESS_TOKEN into the server child's env ONLY (the value
# never enters opencode.json or the store; upstream has no _FILE form).
# Same pathExists gate as grafana — before the owner provisions
# modules/ai/mcp-github/secrets/nixos.yaml everything stays green and github
# is simply absent from opencode.json. t3code inherits it automatically;
# openclaw/mini is deliberately NOT wired (plan §5.3). Owner runbook:
# docs/github-mcp.md.
#
# gitguardian: ggmcp (github.com/GitGuardian/ggmcp v1.0.1, built from the
# upstream uv.lock — not in nixpkgs, not on PyPI) wrapped by flake package
# `mcp-gitguardian` (modules/ai/mcp-gitguardian/package.nix) for the
# "GitGuardian Security Checks" required-PR-check false-positive triage loop
# (sops-encrypted ENC[...] blocks flagged as secrets). stdio transport; auth =
# a GitGuardian personal access token with EXACTLY incidents:read +
# incidents:write — the scope filter HIDES every other tool class
# (scan/honeytokens/share-links/revoke-secret/members), and
# ai-opencode/permissions.nix allowlists only the internal-incident READ
# tools so every triage WRITE (resolve/ignore/reopen/…) stays ask-gated. The
# wrapper reads the token at exec time from the HM sops secret `gg_api_token`
# and exports it as GITGUARDIAN_PERSONAL_ACCESS_TOKEN into the server child's
# env ONLY (upstream has no _FILE form), with ENABLE_LOCAL_OAUTH=false baked
# in (upstream otherwise defaults to an interactive browser login flow).
# Same pathExists gate as grafana/github — before the owner provisions
# modules/ai/mcp-gitguardian/secrets/nixos.yaml everything stays green and
# gitguardian is simply absent from opencode.json. t3code inherits it
# automatically; openclaw/mini is deliberately NOT wired (mini's agent does
# not triage incidents — same reasoning as github). Owner runbook:
# docs/gitguardian-mcp.md.
#
# notification: first-party Effect-TS stdio server from the monorepo workspace
# `packages/notification-mcp` (packaged by modules/ai/mcp-notification/
# package.nix, the proton-mail-mcp packaging pattern). ONE tool — `notify`
# (severity low|normal|high|emergency, title, message, optional tags) — that
# pages the owner's phone through Pushover. Purpose (owner requirement
# 2026-12-14): agents announce an imminent ask-gated operation — or a blocking
# question — BEFORE the permission card appears, so she knows to look; the
# ask card stays the authoritative gate. Doctrine for agents lives in
# AGENTS.md → "Contacting the owner (Pushover)"; design + severity table in
# docs/notification-mcp.md. Auth = the SAME account-wide Pushover pair as
# systemd failure-notifs, but provisioned as its OWN workstation sops secret
# (`notify_pushover_user_key` / `notify_pushover_token` in
# modules/ai/mcp-notification/secrets/nixos.yaml — owner call: reuse the
# existing values or mint a dedicated application token). The server reads
# `_FILE` pointers only, so opencode.json carries two sops PATHS and never a
# value. Same pathExists gate as grafana/github/gitguardian — before the owner
# provisions the yaml everything stays green and notification is simply absent
# from opencode.json. t3code inherits it automatically; openclaw/mini is not
# wired yet (the package builds for aarch64-darwin when wanted).
#
# Only import this aggregate on hosts running the 1Password desktop app
# (today: jacob@nixos). Headless hosts have no app for the relay to talk to —
# they need the SA-token server instead (see modules/ai/mcp-1password).
{ inputs, ... }:
{
  flake.modules.homeManager.opencode-mcp =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      system = pkgs.stdenv.hostPlatform.system;
      onepasswordMcp = inputs.self.packages.${system}.onepassword-mcp;
      mcpGrafana = inputs.self.packages.${system}.mcp-grafana;
      mcpGithubAuthor = inputs.self.packages.${system}.mcp-github-author;
      mcpGitguardian = inputs.self.packages.${system}.mcp-gitguardian;
      notificationMcp = inputs.self.packages.${system}.notification-mcp;

      # Grafana SA token (modules/ai/mcp-grafana/secrets/nixos.yaml, key
      # `grafana_sa_token`) — created by the owner at provisioning time
      # (docs/grafana-mcp.md); until it exists in the git tree the sops
      # declaration below is inert and the grafana server entry is omitted.
      grafanaSopsFile = ../mcp-grafana/secrets/nixos.yaml;
      hasGrafanaToken = builtins.pathExists grafanaSopsFile;

      # GitHub author PAT (modules/ai/mcp-github/secrets/nixos.yaml, key
      # `github_pat_author`) — created by the owner at provisioning time
      # (docs/github-mcp.md §4); until it exists in the git tree the sops
      # declaration below is inert and the github server entry is omitted.
      githubSopsFile = ../mcp-github/secrets/nixos.yaml;
      hasGithubPat = builtins.pathExists githubSopsFile;

      # GitGuardian API token (modules/ai/mcp-gitguardian/secrets/nixos.yaml,
      # key `gg_api_token`) — created by the owner at provisioning time
      # (docs/gitguardian-mcp.md §4); until it exists in the git tree the sops
      # declaration below is inert and the gitguardian server entry is
      # omitted. This pathExists check IS the module's enable flag
      # (gitguardianMcpEnabled ≡ hasGitguardianToken): false while the secret
      # file is absent, so home activation never hard-fails pre-token.
      gitguardianSopsFile = ../mcp-gitguardian/secrets/nixos.yaml;
      hasGitguardianToken = builtins.pathExists gitguardianSopsFile;

      # Notification MCP Pushover credentials (modules/ai/mcp-notification/
      # secrets/nixos.yaml, keys `notify_pushover_user_key` + `notify_pushover_token`)
      # — created by the owner at provisioning time (docs/notification-mcp.md §4);
      # until it exists in the git tree the sops declaration below is inert and the
      # notification server entry is omitted. This pathExists check IS the module's
      # enable flag: false while the secret file is absent, so home activation never
      # hard-fails pre-token.
      notificationSopsFile = ../mcp-notification/secrets/nixos.yaml;
      hasNotificationCredentials = builtins.pathExists notificationSopsFile;
    in
    {
      # Gate on the encrypted file existing: sops-nix checks sopsFile with
      # builtins.pathExists at eval time, and activation would fail trying to
      # decrypt a missing file. Defaults: ~/.config/sops-nix/secrets/<name>,
      # mode 0400, owner jacob — readable by owner and agent shells alike.
      sops.secrets =
        (lib.optionalAttrs hasGrafanaToken {
          grafana_sa_token = {
            sopsFile = grafanaSopsFile;
          };
        })
        // (lib.optionalAttrs hasGithubPat {
          github_pat_author = {
            sopsFile = githubSopsFile;
          };
        })
        // (lib.optionalAttrs hasGitguardianToken {
          gg_api_token = {
            sopsFile = gitguardianSopsFile;
          };
        })
        // (lib.optionalAttrs hasNotificationCredentials {
          notify_pushover_user_key = {
            sopsFile = notificationSopsFile;
          };
          notify_pushover_token = {
            sopsFile = notificationSopsFile;
          };
        });

      programs.opencode.settings.mcp.servers = {
        "1password" = {
          type = "local";
          command = [ "${onepasswordMcp}/bin/1password-mcp" ];
        };
      }
      // lib.optionalAttrs hasGrafanaToken {
        "grafana" = {
          type = "local";
          command = [ "${mcpGrafana}/bin/mcp-grafana" ];
          # NON-secret path only: the wrapper reads the token FILE at exec
          # time and hands mcp-grafana the path (GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE),
          # so the value never enters opencode.json, the store, or the env.
          # Prefer the live sops path so drift is impossible (shell-ssh-sk pattern).
          environment.GRAFANA_TOKEN_FILE = config.sops.secrets.grafana_sa_token.path;
        };
      }
      // lib.optionalAttrs hasGithubPat {
        "github" = {
          type = "local";
          command = [ "${mcpGithubAuthor}/bin/mcp-github-author" ];
          # NON-secret path only: the wrapper reads the PAT FILE at exec time
          # and exports the value as GITHUB_PERSONAL_ACCESS_TOKEN into the
          # server child's env alone — never into opencode.json or the store.
          # Prefer the live sops path so drift is impossible (shell-ssh-sk pattern).
          environment.GITHUB_PAT_FILE = config.sops.secrets.github_pat_author.path;
        };
      }
      // lib.optionalAttrs hasGitguardianToken {
        "gitguardian" = {
          type = "local";
          command = [ "${mcpGitguardian}/bin/mcp-gitguardian" ];
          # NON-secret path only: the wrapper reads the token FILE at exec
          # time and exports the value as GITGUARDIAN_PERSONAL_ACCESS_TOKEN
          # into the server child's env alone — never into opencode.json or
          # the store (upstream has no _FILE form). Prefer the live sops path
          # so drift is impossible (shell-ssh-sk pattern).
          environment.GITGUARDIAN_TOKEN_FILE = config.sops.secrets.gg_api_token.path;
        };
      }
      // lib.optionalAttrs hasNotificationCredentials {
        "notification" = {
          type = "local";
          command = [ "${notificationMcp}/bin/notification-mcp" ];
          # NON-secret paths only: the server reads the Pushover credential FILES at
          # send time (the failure-notifs _FILE contract), so no value ever enters
          # opencode.json, the store, or the server's inherit env. Prefer the live
          # sops paths so drift is impossible (shell-ssh-sk pattern).
          environment.PUSHOVER_USER_KEY_FILE = config.sops.secrets.notify_pushover_user_key.path;
          environment.PUSHOVER_TOKEN_FILE = config.sops.secrets.notify_pushover_token.path;
        };
      };
    };
}
