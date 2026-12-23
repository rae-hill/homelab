{ config, inputs, ... }:
let
  extensions = [ ];
  c = config.constants.dprint;
  dprintFileExtensions = [
    # dprint-plugin-typescript (js + ts)
    ".ts"
    ".tsx"
    ".mts"
    ".cts"
    ".js"
    ".jsx"
    ".mjs"
    ".cjs"
    # dprint-plugin-json
    ".json"
    ".jsonc"
    # dprint-plugin-markdown
    ".md"
    # dprint-plugin-toml
    ".toml"
    # malva (CSS)
    ".css"
    ".scss"
    ".less"
    # markup_fmt (HTML/XML/Vue/Svelte/Astro)
    ".html"
    ".htm"
    ".xml"
    ".vue"
    ".svelte"
    ".astro"
    # pretty_yaml
    ".yaml"
    ".yml"
  ];
in
{
  flake.modules.homeManager.opencode-formatter =
    {
      config,
      pkgs,
      pkgs-unstable,
      ...
    }:
    {
      programs.opencode.settings.formatter = {
        prettier.disabled = true;
        oxfmt.disabled = true;
        biome.disabled = true;

        nixfmt.command = [
          "${pkgs.nixfmt}/bin/nixfmt"
          "$FILE"
        ];

        dprint = {
          command = [
            "${pkgs.dprint}/bin/dprint"
            "fmt"
            "--allow-no-files"
            "--plugins"
          ]
          ++ c.dprintPluginPaths pkgs
          ++ [
            "--"
            "$FILE"
          ];

          extensions = dprintFileExtensions;

          # MUST be per-user, derived rather than hardcoded. This was
          # `/home/rae/.cache/dprint`, and rae's home is mode 0700 — so whenever the
          # opencode server runs as any other user (jacob on the workstation) dprint
          # dies before formatting anything:
          #
          #   Error creating cache directory: Permission denied (os error 13)
          #   -> exit 1, file left byte-for-byte untouched
          #
          # opencode does not surface that failure, so the formatter was a SILENT
          # NO-OP on every file: agent-written code kept whatever spacing it was
          # written with (`function* ()` where dprint wants `function*()`, unsorted
          # imports) and nothing caught it until `checks.formatting`. Agents then
          # commit with --no-verify, which skips the lint-staged `fmt .` that would
          # otherwise have normalised it — so the drift reached branches and CI.
          environment = {
            DPRINT_CACHE_DIR = "${config.home.homeDirectory}/.cache/dprint";
          };
        };
      };
    };
}
