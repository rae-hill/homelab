{ inputs, ... }:
{
  flake.modules.homeManager.opencode-theme =
    { pkgs, pkgs-unstable, ... }:
    {
      # OpenCode V2 keeps terminal-client settings (theme, ...) in cli.json;
      # catppuccin/nix release-26.11 writes programs.opencode.cli now, but keep
      # the explicit V2 cli.json here so the dark mode is pinned too.
      xdg.configFile."opencode/cli.json".text = builtins.toJSON {
        theme = {
          name = "catppuccin-frappe";
          mode = "dark";
        };
      };
    };
}
