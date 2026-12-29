{
  description = "Homelab monorepo with NixOS configurations";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-26.11";
    nixpkgs-unstable.url = "github:nixos/nixpkgs/nixos-unstable";

    nix-darwin.url = "github:nix-darwin/nix-darwin/nix-darwin-26.11";
    nix-darwin.inputs.nixpkgs.follows = "nixpkgs";

    home-manager.url = "github:nix-community/home-manager/release-26.11";
    home-manager.inputs.nixpkgs.follows = "nixpkgs";

    sops-nix.url = "github:Mic92/sops-nix";
    sops-nix.inputs.nixpkgs.follows = "nixpkgs";

    catppuccin.url = "github:catppuccin/nix/release-26.11";

    nixvim.url = "github:nix-community/nixvim/nixos-26.11";

    quadlet-nix.url = "github:SEIAROTg/quadlet-nix";

    nix-minecraft.url = "github:Infinidoge/nix-minecraft";

    flake-parts.url = "github:hercules-ci/flake-parts";

    devshell.url = "github:numtide/devshell";

    import-tree.url = "github:vic/import-tree";

    nix-filter.url = "github:numtide/nix-filter";
  };

  outputs =
    {
      self,
      nixpkgs,
      nixpkgs-unstable,
      catppuccin,
      nixvim,
      home-manager,
      sops-nix,
      nix-darwin,
      quadlet-nix,
      nix-minecraft,
      flake-parts,
      devshell,
      import-tree,
      ...
    }@inputs:
    flake-parts.lib.mkFlake { inherit inputs; } (
      { config, ... }:
      {
        imports = [
          inputs.devshell.flakeModule

          ./nix-config/constants.nix
          ./nix-config/service-registry.nix

          (inputs.import-tree ./nix-config/modules)
          (inputs.import-tree ./nix-config/lib)
          (inputs.import-tree ./nix-config/checks)
          (inputs.import-tree ./nix-config/home-configs)

          # System configs are imported explicitly per host: each directory mixes
          # the flake-parts host definition (default.nix) with plain NixOS/darwin
          # modules (hardware.nix, sops.nix, security.nix, ...) that import-tree
          # would otherwise try to evaluate as flake-parts modules.
          ./nix-config/system-configs/aedilis/default.nix
          ./nix-config/system-configs/augustus/default.nix
          ./nix-config/system-configs/cicero/default.nix
          ./nix-config/system-configs/mini/default.nix
          ./nix-config/system-configs/nixos/default.nix
          ./nix-config/system-configs/praeconinus/default.nix
        ];

        # Lint repo shell scripts through the ShellCheck gate: `nix flake check` /
        # `nix build .#checks.x86_64-linux.shellcheck` builds these specs, which
        # run ShellCheck over the exact script text.
        # - scripts/e2e.sh: the devshell `e2e` command execs the same file.
        # - scripts/agent-git.sh: the devshell `agent-git` command execs the
        #   same file (headless agent commit/push lane; docs/agent-git-1password.md).
        # - .husky/pre-push: the flake-eval gate moved out of lint-staged's
        #   stash/restore window (see docs/nix-store-poisoning/README.md);
        #   husky executes hook files with sh.
        # - .husky/prepare-commit-msg: the Agent-* trailer hook — registered
        #   after the printf '%s' literal-backslash-n bug corrupted a commit's
        #   trailer block (specimen: 30a9fe3cf0 on feat/gitguardian-mcp; git
        #   parsed ZERO trailers) so hook syntax/quoting regressions get
        #   linted going forward.
        flake.lintedShellScripts = [
          (
            pkgs:
            config.constants.shell.checkScriptText pkgs {
              name = "e2e";
              text = builtins.readFile ./scripts/e2e.sh;
            }
          )
          (
            pkgs:
            config.constants.shell.checkScriptText pkgs {
              name = "deploy";
              text = builtins.readFile ./scripts/deploy.sh;
            }
          )
          (
            pkgs:
            config.constants.shell.checkScriptText pkgs {
              name = "reference-repos";
              text = builtins.readFile ./scripts/reference-repos.sh;
            }
          )
          (
            pkgs:
            config.constants.shell.checkScriptText pkgs {
              name = "agent-git";
              text = builtins.readFile ./scripts/agent-git.sh;
            }
          )
          (
            pkgs:
            config.constants.shell.checkScriptText pkgs {
              name = "husky-pre-push";
              text = builtins.readFile ./.husky/pre-push;
              shell = "sh";
            }
          )
          (
            pkgs:
            config.constants.shell.checkScriptText pkgs {
              name = "husky-prepare-commit-msg";
              text = builtins.readFile ./.husky/prepare-commit-msg;
              shell = "sh";
            }
          )
        ];

        perSystem =
          { pkgs, system, ... }:
          let
            # Dprint plugin wasms pinned to the nixos-26.05-packaged versions
            # that checks.formatting used before the channel bump. Verified
            # with dprint 0.64.3 + these wasms: `dprint check` over the repo
            # reports 0 diffs and checks.formatting passes, so the bump does
            # not reformat 84 existing files (the 26.11 plugins changed
            # JSON/TOML/markdown output and dropped the `semiColons` key).
            mkDprintPlugin =
              name: version: url: hash:
              pkgs.runCommand "dprint-plugin-${name}-${version}"
                {
                  src = pkgs.fetchurl { inherit url hash; };
                }
                ''
                  mkdir -p $out
                  cp $src $out/plugin.wasm
                '';
            dprintPlugins = [
              (mkDprintPlugin "dprint-plugin-typescript" "0.95.13"
                "https://plugins.dprint.dev/typescript-0.95.13.wasm"
                "sha256-01MkexYMHoHrBDkw3m+UCtzT1xNlEiHToChNTDDqQ8Q="
              )
              (mkDprintPlugin "dprint-plugin-json" "0.21.1" "https://plugins.dprint.dev/json-0.21.1.wasm"
                "sha256-CetVbLXlgZcrBs6yxFNqkK4DK4TThL7qiDfJkYhFTN8="
              )
              (mkDprintPlugin "dprint-plugin-markdown" "0.20.0" "https://plugins.dprint.dev/markdown-0.20.0.wasm"
                "sha256-XrTiMkgjHOD8a2N5Ips79+D2SbM36s9Hdk7o/iwGIlc="
              )
              (mkDprintPlugin "dprint-plugin-toml" "0.7.0" "https://plugins.dprint.dev/toml-0.7.0.wasm"
                "sha256-ASbIESaRVC0wtSpjkHbsyD4Hus6HdjjO58aRX9Nrhik="
              )
              (mkDprintPlugin "g-plane-malva" "0.15.1" "https://plugins.dprint.dev/g-plane/malva-v0.15.1.wasm"
                "sha256-6ioZNF6j8y0ObHbPdNrjz3eH+WMQdry4s624eTDLnX8="
              )
              (mkDprintPlugin "g-plane-markup_fmt" "0.25.3"
                "https://plugins.dprint.dev/g-plane/markup_fmt-v0.25.3.wasm"
                "sha256-bw7cMRYmqzWYqkp7RjT+HtL5jO6+GW9h/yOGQmw+bbU="
              )
              (mkDprintPlugin "g-plane-pretty_yaml" "0.6.0"
                "https://plugins.dprint.dev/g-plane/pretty_yaml-v0.6.0.wasm"
                "sha256-QKL92nBAMX6xsjUg86AHaaVXHu2wScTKkXXBue66Aa4="
              )
            ];
            pluginPaths = map (p: "${p}/plugin.wasm") dprintPlugins;
            pluginArgs = builtins.concatStringsSep " " pluginPaths;
          in
          {
            _module.args.pkgs = import inputs.nixpkgs {
              inherit system;
              config.allowUnfree = true;
            };

            formatter = pkgs.dprint;

            # Expose the pinned nixfmt so git hooks / CI format Nix with the SAME
            # version as the devshell and the nixvim editor config (deterministic).
            # Invoke via `nix run .#nixfmt`.
            packages.nixfmt = pkgs.nixfmt;

            checks = {
              formatting =
                pkgs.runCommand "check-formatting"
                  {
                    buildInputs = [ pkgs.dprint ];
                    src = ./.;
                  }
                  ''
                    cd $src
                    export DPRINT_CACHE_DIR=${"\${DPRINT_CACHE_DIR:-$TMPDIR/dprint-cache}"}
                    ${pkgs.dprint}/bin/dprint check --allow-no-files --plugins ${pluginArgs}
                    touch $out
                  '';
            };

            devshells.default = {

              packages =
                (with pkgs; [
                  # NixOS tooling
                  sops
                  age
                  nixfmt
                  # JSON tooling — scripts/reference-repos.sh parses/rewrites
                  # repos/reference-repos.json with it.
                  jq
                  # Fleet deployment dispatcher (scripts/deploy.sh -> morph for
                  # the remote NixOS hosts; docs/morph-deploy-plan.md). morph
                  # 1.8.0 is packaged in nixpkgs-26.11 (pkgs/by-name/mo/morph).
                  morph
                  # TypeScript/Node development
                  dprint
                  nodejs_26
                  # Node >=25 no longer ships corepack, and nixpkgs' yarn-berry
                  # lags yarn releases: 4.19 recomputes the builtin-compat patch
                  # hashes in yarn.lock, so mixing a 4.14 devshell yarn with a
                  # 4.19-generated lockfile (packageManager / CI corepack) makes
                  # them fight over the lock on every install. Corepack's own
                  # shims resolve `yarn`/`yarnpkg` from the packageManager field
                  # — the same single source of truth CI uses (setup action runs
                  # `corepack enable`). Tooling that spawns corepack directly
                  # (rsbuild-plugin-arethetypeswrong runs `corepack yarn pack`)
                  # keeps working; with yarn-berry gone from buildEnv there is
                  # no shim collision to strip around.
                  corepack
                  yarn-berry_4-fetcher.yarn-berry-fetcher
                  typescript
                  typescript-language-server
                  python3
                ])
                ++ [
                  # SecretSpec from unstable — 26.11 carries 0.21.1;
                  # repos/secretspec is vendored at the unstable tag (v0.22.0).
                  # See docs/secretspec-migration-plan.md.
                  inputs.nixpkgs-unstable.legacyPackages.${system}.secretspec
                ];
              env = [
                {
                  name = "EDITOR";
                  value = "nvim";
                }
                {
                  name = "DPRINT_CACHE_DIR";
                  value = "/home/jacob/.cache/dprint";
                }
                {
                  # Non-interactive corepack downloads (it otherwise prompts on
                  # first `corepack yarn ...` per pinned packageManager version).
                  name = "COREPACK_ENABLE_DOWNLOAD_PROMPT";
                  value = "0";
                }
                {
                  # The npm `dprint` devDependency (added for CI `yarn docs`)
                  # ships a generic-linux binary that NixOS cannot execute
                  # (stub-ld), and `yarn run` puts node_modules/.bin FIRST on
                  # PATH — so formatting scripts (scripts/typedoc-versioned.mjs)
                  # prefer this store binary. CI (ubuntu) has no DPRINT_BIN and
                  # uses the npm binary from node_modules/.bin.
                  name = "DPRINT_BIN";
                  value = "${pkgs.dprint}/bin/dprint";
                }
                {
                  name = "CHROME_EXECUTABLE";
                  value = "${pkgs.google-chrome}/bin/google-chrome";
                }
                # NOTE: TYPST_ASSETS_DIR is deliberately NOT exported shell-wide.
                # ${self} would freeze the typst assets into a read-only store snapshot
                # (stale on template edits). Consumers resolve the live worktree assets
                # themselves: scripts/e2e.sh exports it from repo_root, the gated vitest
                # live-render test defaults to the repo-relative assets dir, and
                # production gets it from the homelab-api systemd unit
                # (cover-letter-generator doc 05 §D).
                {
                  # Same static print-font bundle the homelab-api unit exports for
                  # headless chrome (features/homelab-api/systemd-service.nix →
                  # FONTCONFIG_FILE): Carlito/Caladea/Liberation so e2e resume
                  # printing resolves fonts exactly like production. The generated
                  # conf still includes ~/.nix-profile and /etc/fonts/conf.d, so
                  # host fonts remain visible to everything else in the devshell.
                  name = "FONTCONFIG_FILE";
                  value = toString (
                    pkgs.makeFontsConf {
                      fontDirectories = [
                        pkgs.carlito
                        pkgs.caladea
                        pkgs.liberation_ttf
                      ];
                    }
                  );
                }
              ];
              commands = [
                {
                  name = "e2e";
                  help = "Runs homelab-e2e-tests against a freshly bundled server; args pass through to vitest (test-file filters)";
                  # The script body lives in scripts/e2e.sh (linted via
                  # flake.lintedShellScripts above; CI runs the file directly).
                  command = ''
                    exec "${self}/scripts/e2e.sh" "$@"
                  '';
                }
                {
                  name = "deploy";
                  help = "Deploy <host|all|list> (morph for remote NixOS, local rebuild for nixos, ssh+darwin-rebuild for mini); gates on a fresh deploy SSH cert; extra args pass through to morph";
                  # Dispatcher lives in scripts/deploy.sh (linted via
                  # flake.lintedShellScripts above). PRJ_ROOT (devshell) keeps
                  # morph/getFlake pointed at the live git checkout, not the
                  # store copy of the script. Authorization + checklists:
                  # .opencode/skills/deploying-hosts/SKILL.md.
                  command = ''
                    exec "${self}/scripts/deploy.sh" "$@"
                  '';
                }
                {
                  name = "reference-repos";
                  help = "Manage shared reference clones (nixpkgs + heavyweight app repos): [ensure] (default) | status | update <name> <sha> | update all — docs/reference-repos.md";
                  # Dispatcher lives in scripts/reference-repos.sh (linted via
                  # flake.lintedShellScripts above). PRJ_ROOT keeps the manifest
                  # read/write pointed at the live git checkout, not the store
                  # copy of the script. Run `reference-repos` (ensure) once per
                  # fresh clone/worktree to symlink the reference repos from the
                  # machine-wide cache; NO startup hook on purpose — a first-ever
                  # ensure on a cold cache downloads gigabytes per pin and must
                  # never silently hang shell entry.
                  command = ''
                    exec "${self}/scripts/reference-repos.sh" "$@"
                  '';
                }
                {
                  name = "agent-git";
                  help = "Headless agent git lane: agent-git <commit|push|approve|doctor> (write lane: bot identity + 1Password SSH key via throwaway ssh-agent; review lane: approve as reviewer bot; docs/agent-git-1password.md)";
                  # Script body lives in scripts/agent-git.sh (linted via
                  # flake.lintedShellScripts above). Self-contained: operates on
                  # the git repo in the CWD, so the store copy is fine (e2e
                  # pattern). Push stays ask-gated in opencode permissions —
                  # only `agent-git commit` is allowlisted.
                  command = ''
                    exec "${self}/scripts/agent-git.sh" "$@"
                  '';
                }
                {
                  name = "permission-gate-test";
                  help = "Run the opencode permission-gate plugin matcher unit tests (node --test)";
                  # Suite lives beside the plugin (nix-config/modules/ai/
                  # ai-opencode/permission-gate-plugin.test.js); also wired as
                  # the `permission-gate` flake check (checks/permission-gate.nix)
                  # and documented in docs/permission-gates.md.
                  command = ''
                    cd "$PRJ_ROOT/nix-config/modules/ai/ai-opencode" && exec node --test
                  '';
                }
                {
                  name = "fmt";
                  help = "Format code with dprint using Nix store plugins";
                  # `--` is required: dprint's `--plugins` takes multiple values and
                  # greedily swallows trailing file args (e.g. `fmt .`) as plugin
                  # paths without it.
                  command = "${pkgs.dprint}/bin/dprint fmt --plugins ${pluginArgs} --";
                }
                {
                  name = "secrets-check";
                  help = "Verify secretspec resolution: secrets-check <host-profile> [--scope <svc>] (agents must pass --reason)";
                  # Manifest lives at nix-config/secretspec.toml (root manifest,
                  # profile = host). See docs/secretspec-migration-plan.md.
                  command = ''
                    profile=$1; shift
                    cd "$PRJ_ROOT/nix-config" && exec secretspec check --profile "$profile" "$@"
                  '';
                }
                {
                  name = "seed-secrets";
                  help = "Stage homelab-server dev fixtures with freshly generated development-profile secrets (repo-root secretspec.toml)";
                  # The staging script consumes the injected JWK_PASSPHRASE /
                  # HMAC_SECRET and writes the gitignored private/ fixture
                  # files that watch commands (`yarn workspace homelab-server
                  # dev`) and serve:test read. See
                  # docs/secretspec-migration-plan.md Phase 2.
                  command = ''
                    cd "$PRJ_ROOT" && exec secretspec run --profile development -- node scripts/stage-e2e-secrets.mjs
                  '';
                }
                {
                  name = "update-missing-hashes";
                  help = "Regenerate missing-hashes.json for Nix yarn-berry builds";
                  command = "${pkgs.yarn-berry_4-fetcher.yarn-berry-fetcher}/bin/yarn-berry-fetcher missing-hashes yarn.lock 2>/dev/null | grep -v '^CacheKey\\|^Success\\|^$' > missing-hashes.json";
                }
                {
                  name = "remote-build-cicero";
                  help = "Rebuild Cicero over ssh";
                  command = "nixos-rebuild --target-host jacob@cicero.plato-splunk.media switch --flake .#cicero --sudo --ask-sudo-password";
                }
                {
                  name = "remote-build-cicero-backup";
                  help = "Rebuild Cicero over ssh";
                  command = "nixos-rebuild --target-host jacob@cicero.neko-bicolor.ts.net switch --flake .#cicero --sudo --ask-sudo-password";
                }
                {
                  name = "rollback-cicero";
                  help = "Rellback Cicero one generation over ssh";
                  command = "nixos-rebuild --target-host jacob@cicero.neko-bicolor.ts.net switch --rollback --flake .#cicero --sudo --ask-sudo-password";
                }
                {
                  name = "remote-build-augustus";
                  help = "Rebuild Augustus over ssh";
                  command = "nixos-rebuild --target-host jacob@augustus.plato-splunk.media switch --flake .#augustus --sudo --ask-sudo-password";
                }
                {
                  name = "remote-build-praeconinus";
                  help = "Rebuild Praeconinus over ssh";
                  command = "nixos-rebuild --target-host jacob@praeconinus.neko-bicolor.ts.net switch --flake .#praeconinus --sudo --ask-sudo-password";
                }
                {
                  name = "remote-build-aedilis";
                  help = "Rebuild Aedilis over ssh";
                  command = "nixos-rebuild --target-host admin@aedilis.neko-bicolor.ts.net switch --flake .#aedilis --sudo --ask-sudo-password";
                }
              ];
            };
          };

        systems = [
          "x86_64-linux"
          "aarch64-darwin"
        ];
      }
    );
}
